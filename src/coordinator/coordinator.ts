/**
 * Coordinator: runs two-phase commit for cross-shard transfers over the two
 * accounts' shards, and is the single place where a transfer's outcome is
 * decided. Each transfer id belongs to exactly one coordinator object, one
 * of a fixed pool (see coordinatorName), which keeps one record per
 * transfer.
 *
 * Why a pool. Reaching a Durable Object that has never existed costs a
 * global lookup, about as long as the whole protocol. One object per
 * transfer paid that on every transfer; pool objects are long-lived, so it
 * is paid once per object. Objects of the earlier scheme (named by the
 * transfer id itself) still answer for the transfers they began.
 *
 *   preparing   ask both shards to reserve their leg (holds.ts)
 *       |  both said yes            -> committing
 *       |  one said no              -> aborting
 *   committing  tell both to commit -> committed  (terminal)
 *   aborting    tell both to abort  -> aborted    (terminal, retryable)
 *
 * The rules this follows
 *  - Persist before you act. The transaction record is in SQLite, and the
 *    recovery alarm is armed, before the first prepare is sent. The
 *    decision (committing or aborting) is in SQLite before any shard is
 *    told about it. A participant can therefore never hold a leg, and never
 *    be told an outcome, that this object does not durably know.
 *  - The decision is made exactly once. This object awaits its shards, so
 *    several runs of the same step can overlap (a client retry, the alarm).
 *    Every state change is a synchronous compare-and-set on the stored
 *    state, so only the first one takes effect.
 *  - Every message to a shard is idempotent, so every step can be repeated
 *    after a crash. The alarm repeats them until the transaction is over.
 *  - Shards are addressed by ACCOUNT, through the same stale-map-aware
 *    router the Worker uses. If a slot moves to another shard in the middle
 *    of a transaction, the hold moves with it and the next message simply
 *    reaches the new owner.
 *
 * What is durable where
 *  The lasting record of a committed transfer is the pair of ledger entries
 *  in the two accounts. This object's own record only has to live until
 *  both shards have acted on the decision; it is kept a while longer for
 *  inspection and then deleted. A transfer id asked about after that is
 *  re-prepared, both shards answer "already applied", and the caller gets
 *  the same result as before.
 *
 *  An aborted transfer applied nothing, so (as on the single-shard path) it
 *  is not final: sending the same id again starts a fresh attempt.
 *
 * Transfers waiting for an operator's approval
 *  A client whose policy asks for approval (clients.ts `needsApproval`)
 *  proposes its transfer here (`propose`) instead of running it. The
 *  record carries an approval: its id, `pending`, and when it expires.
 *  The attempt prepares as any other, so both legs are held (holds.ts) and
 *  the money cannot be spent twice; then, both shards having said yes, it
 *  does not decide: it waits, still `preparing`, due at its expiry. Out of
 *  `pending` there is exactly one way, each a compare-and-set on the
 *  approval still `pending` and the attempt still `preparing`, in one
 *  synchronous transaction:
 *
 *    approve  (`decideApproval`, before the expiry) -> approved; the next
 *             prepare round decides committing
 *    reject   (`decideApproval`)                    -> rejected + aborting
 *    expire   (the alarm, or a late approve)        -> expired  + aborting
 *
 *  So an approval has one outcome, the money moves at most once (the
 *  commit is the ordinary one, under the transfer id), and a rejected or
 *  expired one releases its holds by the ordinary abort. Every prepare
 *  round re-reads the approval after its votes: while it is `pending` no
 *  round decides to commit, whoever runs it (a retry, another client
 *  sending the same id through `run`, the alarm). A rejected or expired
 *  record binds its id, as a committed one does, until it is purged.
 *  specs/approval.spock models it.
 *
 *  Why here. The coordinator of a transfer id already is the one place
 *  that decides its outcome, durably, with a recovery alarm, and the
 *  shards' in-doubt checks already ask it (a pending approval answers
 *  them "pending", so their holds stay). The approval is one more
 *  condition on the same decision, so it cannot race with it.
 */

import { PENDING_LIST_LIMIT } from "../core/limits";
import {
  newPooledId,
  pooledIdPattern,
  poolIndexOf,
  validatePooledId,
} from "../core/ids";
import { DurableObject } from "cloudflare:workers";
import {
  capture,
  DomainError,
  type ErrorCode,
  type Failure,
  type Result,
} from "../core/errors";
import type { PrepareOutcome, TransferLeg } from "../ledger/holds";
import type {
  TransferOutcome,
  TransferRequest,
  TransferTiming,
} from "../ledger/ledger";
import { errorFields, log, logRef, logRefs } from "../core/log";
import {
  KV_COMMITTED_MIGRATION,
  KV_COMMITTED_WITHOUT_ROWID_MIGRATION,
  KV_TXNS_MIGRATION,
  KvTxnEngine,
  type KvTxnOutcome,
  type KvTxnRequest,
} from "./kv-commits";
import type { KvPartRef } from "../kv/txn";
import { CLIENT_KEY_RETENTION_MS } from "../kv/kv";
import { runMigrations, type Migration } from "../core/migrations";
import {
  ChangesetEngine,
  CHANGESETS_MIGRATION,
  DISCARDS_MIGRATION,
  PROPOSED_FROM_MIGRATION,
  WRITE_SINCE_MIGRATION,
  CHANGESET_ID_PATTERN,
  type ChangesetProposal,
  type ChangesetReview,
  type ChangesetView,
} from "./changesets";
import type { GateFacts } from "./gate";
import {
  SagaEngine,
  SAGA_ID_PATTERN,
  sagaPoolKey,
  type SagaState,
  type SagaSubmission,
  type SagaTransfers,
  type SagaView,
} from "./sagas";
import { recordTransfer } from "../core/observability";
import {
  coordinatorStub,
  holdIfStranded,
  isCoordinatorNamed,
} from "../cluster/residency";
import { recoveryDueAt, withRetry } from "../core/retry";
import { callOwner } from "../cluster/router";
import { validateAmount, validateId } from "../core/validation";

/** The stages of a transaction. See the module comment. */
export type TxnState =
  "preparing" | "committing" | "committed" | "aborting" | "aborted";

/** Where an approval stands. */
export type ApprovalState = "pending" | "approved" | "rejected" | "expired";

/** A transfer's approval, as its record keeps it. */
export interface ApprovalRecord {
  /** `apr_<pool>_<24 hex digits>`: names the coordinator, says nothing else. */
  readonly id: string;
  readonly state: ApprovalState;
  /** The client that proposed the transfer. */
  readonly client: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
  /** Whether both legs are held: the transfer only waits for the decision. */
  readonly held: boolean;
}

/** What a proposal asks: who proposes, and how long it may wait. */
export interface ApprovalRequest {
  readonly client: string;
  readonly ttlMs: number;
}

/** Where a coordinated transfer stands, as the API shows it. */
export type TransferStatusName =
  | "pending_approval"
  | "approved"
  | "preparing"
  | "committing"
  | "committed"
  | "aborting"
  | "aborted"
  | "rejected"
  | "expired";

/** A coordinated transfer, as its client and an operator see it. */
export interface TransferStatus {
  readonly transferId: string;
  readonly fromAccount: string;
  readonly toAccount: string;
  readonly amount: number;
  readonly status: TransferStatusName;
  readonly approvalId: string | null;
  /** The client that proposed it, when it waited for approval. */
  readonly client: string | null;
  readonly requestedAt: number | null;
  readonly expiresAt: number | null;
  /** Why it was aborted, rejected or expired. */
  readonly failure: Failure | null;
}

/** How a proposal ended for its caller. */
export type ProposeOutcome =
  | {
      readonly status: "pending_approval";
      readonly approvalId: string;
      readonly transferId: string;
      readonly expiresAt: number;
    }
  | {
      readonly status: "committed";
      readonly transfer: TransferRequest;
      readonly replayed: boolean;
    };

/**
 * The coordinator that keeps the change set `id`. The data route asks it
 * only for the caller's own change set (`changesetStatus` with the
 * client), the admin routes for any.
 * @throws DomainError `not_found` for an id that names no pool object.
 */
export function coordinatorOfChangeset(
  env: Cloudflare.Env,
  id: string,
): DurableObjectStub<Coordinator> {
  return pooledCoordinator(env, CHANGESET_ID_PATTERN, id, "change set");
}

/**
 * The coordinator that keeps `client`'s sagas: every one of a client's in
 * one pool object, which counts them (coordinator/sagas.ts).
 */
export function sagaCoordinatorFor(
  env: Cloudflare.Env,
  client: string,
): DurableObjectStub<Coordinator> {
  return coordinatorFor(env, sagaPoolKey(client));
}

/**
 * The coordinator that keeps the saga `id`. The data routes ask it only
 * about the caller's own saga (with its client), the admin routes about
 * any.
 * @throws DomainError `not_found` for an id that names no pool object.
 */
export function coordinatorOfSaga(
  env: Cloudflare.Env,
  id: string,
): DurableObjectStub<Coordinator> {
  return pooledCoordinator(env, SAGA_ID_PATTERN, id, "saga");
}

/** An approval id: the pool object's index, then 24 random hex digits. */
export const APPROVAL_ID_PATTERN = pooledIdPattern("apr");

/**
 * An approval id, as a path names it.
 * @throws DomainError `not_found` for one that cannot name an approval.
 */
export function validateApprovalId(approvalId: string): string {
  return validatePooledId(APPROVAL_ID_PATTERN, approvalId, "approval");
}

/**
 * The coordinator that keeps the approval `approvalId`, as for change
 * sets and sagas.
 * @throws DomainError `not_found` for an id that names no pool object.
 */
export function coordinatorOfApproval(
  env: Cloudflare.Env,
  approvalId: string,
): DurableObjectStub<Coordinator> {
  return pooledCoordinator(env, APPROVAL_ID_PATTERN, approvalId, "approval");
}

/**
 * The pool object a pooled record's id names (an approval's, a change
 * set's, a saga's: core/ids.ts).
 * @throws DomainError `not_found` ("no such <noun>") for an id that names
 *   none.
 */
function pooledCoordinator(
  env: Cloudflare.Env,
  pattern: RegExp,
  id: string,
  noun: string,
): DurableObjectStub<Coordinator> {
  const index = poolIndexOf(pattern, id, COORDINATOR_POOL_SIZE);
  if (index === null) {
    throw new DomainError("not_found", `no such ${noun}`);
  }
  return coordinatorStub(env, `pool#${index}`);
}

/** What a participant is told when it asks about a hold it is unsure of. */
export type Decision = "commit" | "abort" | "pending";

/** The stored state of one transaction. */
export interface TxnRecord {
  readonly transfer: TransferRequest;
  readonly state: TxnState;
  /** Why it was aborted. Null unless aborting or aborted. */
  readonly failure: Failure | null;
  /**
   * True when both legs were found already applied, so this run changed
   * nothing: the caller is told it was a replay.
   */
  readonly replayed: boolean;
  /** The Worker request that started the current attempt, for log tracing. */
  readonly requestId: string;
  /** How many alarm runs have failed in a row. */
  readonly recoveryAttempts: number;
  /**
   * Which attempt this is: a number that grows each time an aborted
   * transfer id is used again and never repeats, even after a purge (see
   * nextAttempt). Every leg and hold carries it, and every
   * state change compares it, so nothing from a superseded attempt (a slow
   * driver, a late prepare, an old hold) can act on the current one.
   */
  readonly attempt: number;
  /**
   * The first attempt this record knew: the attempt it was created for.
   * A record replaced by a new attempt (after an abort) keeps it, so every
   * attempt from this one on was this record's. A hold of an earlier
   * attempt is from before the record existed: an earlier use of the id
   * whose record was purged, which may have committed (see resolve).
   * Records from before it was kept count as knowing every attempt (0).
   */
  readonly knownSince: number;
  /**
   * The accounts whose legs the commit found lost to a restore (finish).
   * Never applied later: an in-doubt hold of one is told to abort.
   */
  readonly lostAccounts: readonly string[];
  /** Its approval, when it waits, or waited, for one; null otherwise. */
  readonly approval: ApprovalRecord | null;
  /**
   * The client that sent the attempt (attribution), handed on with its
   * legs; null for a record from before it was kept.
   */
  readonly by: string | null;
}

/**
 * How soon the alarm takes over a transaction whose inline run has not
 * finished, in milliseconds. Longer than a healthy run, so in the normal
 * case the alarm finds nothing to do.
 */
export const RECOVERY_DELAY_MS = 5_000;

/** Cap for the delay between recovery attempts, in milliseconds. */
const MAX_RECOVERY_DELAY_MS = 60_000;

/**
 * Failed recovery runs after which a transaction that is still only
 * preparing is given up and aborted. Bounds how long funds stay held when a
 * shard is unreachable. A transaction that has DECIDED is never given up:
 * its outcome must reach both shards, however long that takes.
 */
export const MAX_PREPARE_RECOVERY_ATTEMPTS = 8;

/**
 * How long a finished transaction's record is kept before it is deleted,
 * in milliseconds. It is not needed for correctness (see the module
 * comment); the window is for operators.
 */
export const TXN_RETENTION_MS = 24 * 60 * 60 * 1_000;

/**
 * How long a finished multi-slot key-value commit's record is kept: past
 * the shards' own records of its parts (CLIENT_KEY_RETENTION_MS, on their
 * clocks), by more than two clocks differ. A retry while any part's record
 * still stands is then answered from this record, never begun again with
 * some parts remembered and others forgotten.
 */
export const KV_TXN_RETENTION_MS = CLIENT_KEY_RETENTION_MS + 5 * 60 * 1_000;

/** How many coordinator objects share the transfers. */
export const COORDINATOR_POOL_SIZE = 64;

/** Transactions one alarm run recovers or purges, at most. */
const ALARM_BATCH = 32;

/**
 * The name of the coordinator object that owns `transferId`. "#" cannot
 * occur in a transfer id (see validateId), so these names never collide
 * with those of the earlier one-object-per-transfer scheme.
 */
export function coordinatorName(transferId: string): string {
  // FNV-1a: stable across deploys and runtimes, which is all this needs.
  let hash = 0x811c9dc5;
  for (let index = 0; index < transferId.length; index++) {
    hash ^= transferId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `pool#${(hash >>> 0) % COORDINATOR_POOL_SIZE}`;
}

/** The coordinator object that owns `transferId`. */
export function coordinatorFor(
  env: Cloudflare.Env,
  transferId: string,
): DurableObjectStub<Coordinator> {
  return coordinatorStub(env, coordinatorName(transferId));
}

/**
 * Prepare failures that are a definite "no" from a participant. Anything
 * else is an infrastructure problem with an unknown outcome and is retried.
 */
const NO_VOTE_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "invalid_request",
  "account_not_found",
  "insufficient_funds",
  "balance_limit_exceeded",
  "idempotency_conflict",
  // The client the leg is attributed to is suspended (src/shard/
  // suspensions.ts): a definite no, so the transfer aborts (I63).
  "client_suspended",
]);

/**
 * The number of a new attempt. Attempts must never repeat for a transfer
 * id, even after the record has been purged and the counter lost: a hold or
 * a late message from an old attempt would otherwise be taken for the new
 * one. So the number is the current time in milliseconds, or one more than
 * the previous attempt if that is larger (a clock that went backwards).
 */
export function nextAttempt(previous: number): number {
  // semguard: -clock-orders-nothing -- attempts only need to never repeat, even once the record is purged; max(previous + 1, ...) keeps them increasing
  return Math.max(previous + 1, Date.now());
}

const COORDINATOR_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "transaction record",
    statements: [
      // Exactly one row: this object coordinates exactly one transfer id.
      `CREATE TABLE txn (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         transfer_id TEXT NOT NULL,
         from_account TEXT NOT NULL,
         to_account TEXT NOT NULL,
         amount INTEGER NOT NULL,
         state TEXT NOT NULL CHECK (state IN
           ('preparing', 'committing', 'committed', 'aborting', 'aborted')),
         failure_code TEXT,
         failure_reason TEXT,
         replayed INTEGER NOT NULL DEFAULT 0,
         request_id TEXT NOT NULL,
         recovery_attempts INTEGER NOT NULL DEFAULT 0,
         purge_at INTEGER
       )`,
    ],
  },
  {
    version: 2,
    name: "attempt number",
    statements: [
      "ALTER TABLE txn ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1",
    ],
  },
  {
    version: 3,
    name: "many transactions per object",
    statements: [
      // One row per transfer id. `due_at` is when the alarm must next look
      // at the row: to recover it while it is unfinished, to purge it once
      // finished. The object's one alarm is set to the earliest.
      `CREATE TABLE txns (
         transfer_id TEXT PRIMARY KEY,
         from_account TEXT NOT NULL,
         to_account TEXT NOT NULL,
         amount INTEGER NOT NULL,
         state TEXT NOT NULL CHECK (state IN
           ('preparing', 'committing', 'committed', 'aborting', 'aborted')),
         failure_code TEXT,
         failure_reason TEXT,
         replayed INTEGER NOT NULL DEFAULT 0,
         request_id TEXT NOT NULL,
         recovery_attempts INTEGER NOT NULL DEFAULT 0,
         purge_at INTEGER,
         attempt INTEGER NOT NULL,
         due_at INTEGER
       )`,
      "CREATE INDEX txns_by_due ON txns (due_at) WHERE due_at IS NOT NULL",
      // An object of the earlier scheme keeps its one transaction, due at
      // once if unfinished, so its alarm picks it up as before.
      `INSERT INTO txns
         (transfer_id, from_account, to_account, amount, state, failure_code,
          failure_reason, replayed, request_id, recovery_attempts, purge_at,
          attempt, due_at)
       SELECT transfer_id, from_account, to_account, amount, state,
              failure_code, failure_reason, replayed, request_id,
              recovery_attempts, purge_at, attempt,
              CASE WHEN state IN ('committed', 'aborted')
                   THEN COALESCE(purge_at, 0) ELSE 0 END
       FROM txn`,
      "DROP TABLE txn",
    ],
  },
  {
    version: 4,
    name: "multi-slot key-value transactions",
    statements: KV_TXNS_MIGRATION,
  },
  {
    version: 5,
    name: "the first attempt a record knew, and the legs lost to a restore",
    statements: [
      // NULL for a record from before: it counts as knowing every attempt.
      "ALTER TABLE txns ADD COLUMN known_since INTEGER",
      // A JSON array of account ids; NULL for none.
      "ALTER TABLE txns ADD COLUMN lost_accounts TEXT",
    ],
  },
  {
    version: 6,
    name: "committed key-value transactions remembered after their purge",
    statements: KV_COMMITTED_MIGRATION,
  },
  {
    version: 7,
    name: "remembered key-value transactions without a rowid",
    statements: KV_COMMITTED_WITHOUT_ROWID_MIGRATION,
  },
  {
    version: 8,
    name: "the client that sent each transfer",
    // Attribution (THREAT-MODEL.md, I28): handed to both legs' prepares,
    // and so to the entries their commits make. NULL for a record from
    // before: its legs record no client.
    statements: ["ALTER TABLE txns ADD COLUMN written_by TEXT"],
  },
  {
    version: 9,
    name: "transfers waiting for an operator's approval",
    statements: [
      // All NULL for a transfer that needs no approval, and for every
      // record from before approvals.
      "ALTER TABLE txns ADD COLUMN approval_id TEXT",
      "ALTER TABLE txns ADD COLUMN approval_state TEXT",
      "ALTER TABLE txns ADD COLUMN approval_client TEXT",
      "ALTER TABLE txns ADD COLUMN approval_requested_at INTEGER",
      "ALTER TABLE txns ADD COLUMN approval_expires_at INTEGER",
      "ALTER TABLE txns ADD COLUMN approval_held INTEGER NOT NULL DEFAULT 0",
      `CREATE UNIQUE INDEX txns_by_approval ON txns (approval_id)
       WHERE approval_id IS NOT NULL`,
    ],
  },
  {
    version: 10,
    name: "change sets waiting for an operator's review",
    // New tables only (coordinator/changesets.ts): code from before
    // ignores them, so a rollback runs as before (expand-then-contract).
    statements: CHANGESETS_MIGRATION,
  },
  {
    version: 11,
    name: "discarded branch proposals' keys",
    // A new table only (coordinator/changesets.ts): code from before
    // ignores it, and stages as before (expand-then-contract).
    statements: DISCARDS_MIGRATION,
  },
  {
    version: 12,
    name: "where a change set was proposed from",
    // A nullable column only (coordinator/changesets.ts PROPOSED_FROM_MIGRATION):
    // code from before never names it, and a row it stages reads as of
    // unknown origin (expand-then-contract).
    statements: PROPOSED_FROM_MIGRATION,
  },
  {
    version: 13,
    name: "where a change set's absent keys were read",
    // A nullable column only (coordinator/changesets.ts WRITE_SINCE_MIGRATION):
    // code from before never names it, and commits on the versions alone,
    // as it did (expand-then-contract).
    statements: WRITE_SINCE_MIGRATION,
  },
];

type TxnRow = {
  transfer_id: string;
  from_account: string;
  to_account: string;
  amount: number;
  state: TxnState;
  failure_code: Failure["code"] | null;
  failure_reason: string | null;
  replayed: number;
  request_id: string;
  recovery_attempts: number;
  purge_at: number | null;
  attempt: number;
  known_since: number | null;
  lost_accounts: string | null;
  approval_id: string | null;
  approval_state: ApprovalState | null;
  approval_client: string | null;
  approval_requested_at: number | null;
  approval_expires_at: number | null;
  approval_held: number;
  written_by: string | null;
};

function toRecord(row: TxnRow): TxnRecord {
  return {
    transfer: {
      transferId: row.transfer_id,
      fromAccount: row.from_account,
      toAccount: row.to_account,
      amount: row.amount,
    },
    state: row.state,
    failure:
      row.failure_code === null
        ? null
        : { code: row.failure_code, reason: row.failure_reason ?? "" },
    replayed: row.replayed === 1,
    requestId: row.request_id,
    recoveryAttempts: row.recovery_attempts,
    attempt: row.attempt,
    knownSince: row.known_since ?? 0,
    lostAccounts: row.lost_accounts === null ? [] : parseIds(row.lost_accounts),
    by: row.written_by,
    approval:
      row.approval_id === null || row.approval_state === null
        ? null
        : {
            id: row.approval_id,
            state: row.approval_state,
            client: row.approval_client ?? "",
            requestedAt: row.approval_requested_at ?? 0,
            expiresAt: row.approval_expires_at ?? 0,
            held: row.approval_held === 1,
          },
  };
}

/** What a transfer waiting for its approval answers `run`. */
function awaitingFailure(): Failure {
  return {
    code: "transfer_in_progress",
    reason:
      "the transfer waits for an operator's approval; nothing has moved yet: GET /ledger/transfers/<id> says when it is decided",
  };
}

/**
 * Whether the attempt only waits for an operator: both legs held, the
 * approval pending. Nothing but a decision on it moves it on.
 */
function awaitingApproval(record: TxnRecord): boolean {
  return (
    record.state === "preparing" &&
    record.approval?.state === "pending" &&
    record.approval.held
  );
}

/** Whether an operator rejected the approval, or it expired. */
function approvalRefused(record: TxnRecord): boolean {
  return (
    record.approval?.state === "rejected" ||
    record.approval?.state === "expired"
  );
}

/** The record as the API shows it. */
export function statusOf(record: TxnRecord): TransferStatus {
  const approval = record.approval;
  let status: TransferStatusName = record.state;
  if (approval?.state === "rejected" || approval?.state === "expired") {
    status = approval.state;
  } else if (record.state === "preparing" && approval?.state === "pending") {
    status = "pending_approval";
  } else if (record.state === "preparing" && approval?.state === "approved") {
    status = "approved";
  }
  return {
    ...record.transfer,
    status,
    approvalId: approval?.id ?? null,
    client: approval?.client ?? null,
    requestedAt: approval?.requestedAt ?? null,
    expiresAt: approval?.expiresAt ?? null,
    failure: record.failure,
  };
}

/** The failure a refused approval answers a retry of its transfer with. */
function refusedFailure(record: TxnRecord): Failure {
  return {
    code: "approval_refused",
    reason:
      record.approval?.state === "expired"
        ? "the transfer's approval expired before an operator approved it; nothing moved"
        : "an operator rejected the transfer; nothing moved",
  };
}

/** A JSON array of ids, as finish writes it. */
function parseIds(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed)
    ? parsed.filter((id): id is string => typeof id === "string")
    : [];
}

function isTerminal(state: TxnState): boolean {
  return state === "committed" || state === "aborted";
}

function sameTransfer(a: TransferRequest, b: TransferRequest): boolean {
  return (
    a.transferId === b.transferId &&
    a.fromAccount === b.fromAccount &&
    a.toAccount === b.toAccount &&
    a.amount === b.amount
  );
}

/** The two legs of an attempt: the debit first, then the credit. */
function legsOf(record: TxnRecord): [TransferLeg, TransferLeg] {
  const { transferId, fromAccount, toAccount, amount } = record.transfer;
  const { attempt, by } = record;
  return [
    {
      transferId,
      accountId: fromAccount,
      counterparty: toAccount,
      amount: -amount,
      attempt,
      by,
    },
    {
      transferId,
      accountId: toAccount,
      counterparty: fromAccount,
      amount,
      attempt,
      by,
    },
  ];
}

function sameLeg(a: TransferLeg, b: TransferLeg): boolean {
  return (
    a.transferId === b.transferId &&
    a.accountId === b.accountId &&
    a.counterparty === b.counterparty &&
    a.amount === b.amount &&
    a.attempt === b.attempt
  );
}

/** A participant's answer to prepare. */
type Vote =
  | { readonly yes: true; readonly outcome: PrepareOutcome }
  | { readonly yes: false; readonly failure: Failure };

/** The two-phase commit coordinator. See the module comment. */
export class Coordinator extends DurableObject<Cloudflare.Env> {
  private readonly sql: SqlStorage;

  /**
   * When the alarm is set for, as far as this instance knows; null when
   * unknown. Only to save storage writes: losing it on eviction just means
   * the alarm is set again.
   */
  private alarmAt: number | null = null;

  /** Multi-slot key-value transactions (coordinator/kv-commits.ts). */
  private readonly kv: KvTxnEngine;

  /** Change sets waiting for review (coordinator/changesets.ts). */
  private readonly changesets: ChangesetEngine;

  /** Sagas (coordinator/sagas.ts). */
  private readonly sagas: SagaEngine;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.kv = new KvTxnEngine(
      ctx.storage,
      env,
      {
        recoveryDelayMs: RECOVERY_DELAY_MS,
        maxRecoveryDelayMs: MAX_RECOVERY_DELAY_MS,
        maxPrepareRecoveryAttempts: MAX_PREPARE_RECOVERY_ATTEMPTS,
        retentionMs: KV_TXN_RETENTION_MS,
        nextAttempt,
      },
      () => this.armAlarm(),
    );
    this.changesets = new ChangesetEngine(
      ctx.storage,
      env,
      () => this.poolIndex(),
      (request, requestId) => this.kv.run(request, requestId),
      (txnId, failure) => this.kv.settleUndecided(txnId, failure),
    );
    this.sagas = new SagaEngine(
      ctx.storage,
      env,
      () => this.poolIndex(),
      (request, requestId) => this.kv.run(request, requestId),
      this.sagaTransfers(),
    );
  }

  // Sagas (coordinator/sagas.ts)

  /**
   * Records a saga, or finds the one its Idempotency-Key recorded
   * (`replayed`), and runs it as far as it goes now; the alarm does the
   * rest. Answers where it stands.
   */
  async startSaga(
    submission: SagaSubmission,
    requestId: string,
  ): Promise<Result<{ saga: SagaView; replayed: boolean }>> {
    this.ensureSchema();
    const recorded = capture(() => this.sagas.submit(submission, requestId));
    if (!recorded.ok) {
      return recorded;
    }
    await this.armAlarm();
    await this.sagas.drive(recorded.value.id, requestId);
    await this.armAlarm();
    const saga = this.sagas.view(recorded.value.id, null);
    if (saga === null) {
      return {
        ok: false,
        error: { code: "not_found", reason: "no such saga" },
      };
    }
    return { ok: true, value: { saga, replayed: recorded.value.replayed } };
  }

  /**
   * One saga of `client`'s; null for none (or another client's). An open
   * one has the alarm armed for it (a no-op when it is already), so that
   * a saga left with no alarm (an object evicted between recording it and
   * arming it) is woken by its agent's next look.
   */
  async sagaStatus(id: string, client: string): Promise<SagaView | null> {
    this.ensureSchema();
    const saga = this.sagas.view(id, client);
    if (
      saga !== null &&
      (saga.state === "running" || saga.state === "compensating")
    ) {
      await this.armAlarm();
    }
    return saga;
  }

  /** `client`'s sagas here, newest first; with `state`, only those. */
  listSagas(client: string, state: SagaState | null): SagaView[] {
    this.ensureSchema();
    return this.sagas.list(client, state);
  }

  /**
   * Asks `client`'s running saga to stop and compensate what it applied,
   * and runs it as far as it goes now. Idempotent: `cancelled` says
   * whether this call asked it.
   */
  async cancelSaga(
    id: string,
    client: string,
    requestId: string,
  ): Promise<Result<{ cancelled: boolean; saga: SagaView }>> {
    return this.cancelAs(id, client, requestId);
  }

  /**
   * Every saga here (operators), stuck ones first, then newest first;
   * with `state`, only those.
   */
  listAllSagas(state: SagaState | null): SagaView[] {
    this.ensureSchema();
    return this.sagas.list(null, state);
  }

  /** Any saga (operators). */
  sagaForReview(id: string): SagaView | null {
    this.ensureSchema();
    return this.sagas.view(id, null);
  }

  /** An operator's cancel of any running saga. */
  async cancelSagaAsOperator(
    id: string,
    requestId: string,
  ): Promise<Result<{ cancelled: boolean; saga: SagaView }>> {
    return this.cancelAs(id, null, requestId);
  }

  /**
   * An operator's way out of a stuck saga: retry it (and run it as far as
   * it goes now) or abandon it. Idempotent: `changed` says whether this
   * call changed it.
   */
  async resolveSaga(
    id: string,
    action: "retry" | "abandon",
    note: string | null,
    requestId: string,
  ): Promise<Result<{ changed: boolean; saga: SagaView }>> {
    this.ensureSchema();
    const changed = capture(() => this.sagas.resolve(id, action, note));
    if (!changed.ok) {
      return changed;
    }
    await this.armAlarm();
    if (changed.value && action === "retry") {
      await this.sagas.drive(id, requestId);
      await this.armAlarm();
    }
    const saga = this.sagas.view(id, null);
    if (saga === null) {
      return {
        ok: false,
        error: { code: "not_found", reason: "no such saga" },
      };
    }
    return { ok: true, value: { changed: changed.value, saga } };
  }

  private async cancelAs(
    id: string,
    client: string | null,
    requestId: string,
  ): Promise<Result<{ cancelled: boolean; saga: SagaView }>> {
    this.ensureSchema();
    const cancelled = capture(() =>
      this.sagas.cancel(id, client, client === null ? "operator" : "agent"),
    );
    if (!cancelled.ok) {
      return cancelled;
    }
    await this.armAlarm();
    await this.sagas.drive(id, requestId);
    await this.armAlarm();
    const saga = this.sagas.view(id, client);
    if (saga === null) {
      return {
        ok: false,
        error: { code: "not_found", reason: "no such saga" },
      };
    }
    return { ok: true, value: { cancelled: cancelled.value, saga } };
  }

  /**
   * How a saga's transfer reaches its coordinator: this object itself
   * when the transfer id names it (a call to its own stub could wait on
   * itself), another pool object's stub otherwise. Each call idempotent:
   * keyed by the transfer id.
   */
  private sagaTransfers(): SagaTransfers {
    const own = (transferId: string): boolean =>
      coordinatorName(transferId) === `pool#${this.poolIndex()}`;
    return {
      run: async (transfer, requestId, by) =>
        own(transfer.transferId)
          ? this.run(transfer, requestId, by)
          : await withRetry(
              async (): Promise<Result<TransferOutcome>> =>
                await coordinatorFor(this.env, transfer.transferId).run(
                  transfer,
                  requestId,
                  by,
                ),
            ),
      propose: async (transfer, requestId, approval) =>
        own(transfer.transferId)
          ? this.propose(transfer, requestId, approval)
          : await withRetry(
              async (): Promise<Result<ProposeOutcome>> =>
                await coordinatorFor(this.env, transfer.transferId).propose(
                  transfer,
                  requestId,
                  approval,
                ),
            ),
      status: async (transferId) =>
        own(transferId)
          ? this.transferStatus(transferId)
          : await withRetry(
              async (): Promise<TransferStatus | null> =>
                await coordinatorFor(this.env, transferId).transferStatus(
                  transferId,
                ),
            ),
    };
  }

  // Change sets (coordinator/changesets.ts)

  /**
   * Stages a change set, or answers the one its Idempotency-Key staged
   * (`replayed`). Nothing is written or locked.
   */
  async proposeChangeset(
    proposal: ChangesetProposal,
  ): Promise<Result<{ changeset: ChangesetView; replayed: boolean }>> {
    this.ensureSchema();
    const result = this.changesets.propose(proposal);
    await this.armAlarm();
    return result;
  }

  /**
   * Holds `client`'s `idempotencyKey` (a stored key, as the Worker made
   * it) against staging, for the discard of a branch being proposed
   * under it: false when a change set of the client's is staged under it
   * (ChangesetEngine.reserveDiscard). Repeating it answers the same.
   */
  reserveBranchDiscard(
    idempotencyKey: string,
    client: string,
    branch?: string,
  ): boolean {
    this.ensureSchema();
    return this.changesets.reserveDiscard(
      idempotencyKey,
      client,
      Date.now(),
      branch,
    );
  }

  /** One change set of `client`'s; null for none (or another client's). */
  changesetStatus(id: string, client: string): ChangesetView | null {
    this.ensureSchema();
    return this.changesets.view(id, client);
  }

  /** One change set with its staged values, for an operator. Read-only. */
  changesetForReview(id: string): ChangesetReview | null {
    this.ensureSchema();
    return this.changesets.review(id);
  }

  /** The change sets waiting here (pending or being applied). Read-only. */
  listChangesets(): ChangesetView[] {
    this.ensureSchema();
    return this.changesets.list();
  }

  /**
   * An operator's decision on a change set (approve before it expires, or
   * reject): exactly one of approve, reject and expiry takes effect. An
   * approved change set's commit runs here before the answer, as far as
   * it can (the alarm finishes what it cannot). Idempotent: deciding one
   * already decided answers where it stands, `decided: false`.
   */
  async decideChangeset(
    id: string,
    decision: "approve" | "reject",
    requestId: string,
    note: string | null = null,
    facts: GateFacts | null = null,
  ): Promise<Result<{ decided: boolean; changeset: ChangesetView }>> {
    this.ensureSchema();
    const decided = capture(() => this.changesets.decide(id, decision, note));
    if (!decided.ok) {
      return decided;
    }
    await this.armAlarm();
    if (decided.value && decision === "approve") {
      await this.changesets.apply(id, requestId, facts);
      await this.armAlarm();
    }
    const changeset = this.changesets.view(id, null);
    if (changeset === null) {
      return {
        ok: false,
        error: { code: "not_found", reason: "no such change set" },
      };
    }
    return { ok: true, value: { decided: decided.value, changeset } };
  }

  /** Runs a multi-slot key-value transaction. See coordinator/kv-commits.ts. */
  async runKv(
    request: KvTxnRequest,
    requestId: string,
  ): Promise<Result<KvTxnOutcome>> {
    this.ensureSchema();
    return this.kv.run(request, requestId);
  }

  /**
   * A committed key-value transaction's sequences and note, for a replay
   * that answers from them (routes/undo.ts); null when it cannot.
   * Read-only.
   */
  kvCommittedNote(
    txnId: string,
    fingerprint: string,
  ): {
    readonly sequences: Readonly<Record<number, number>>;
    readonly note: string | null;
  } | null {
    this.ensureSchema();
    return this.kv.committedNote(txnId, fingerprint);
  }

  /** Answers a shard about a prepared transaction part. Read-only. */
  resolveKv(ref: KvPartRef): Decision | "unknown" {
    this.ensureSchema();
    return this.kv.resolve(ref);
  }

  /** The stored state of a key-value transaction. For tests. */
  kvStatus(txnId: string): { state: string; attempt: number } | null {
    this.ensureSchema();
    return this.kv.status(txnId);
  }

  /** One phase of a key-value transaction. For tests. */
  async advanceKv(txnId: string): Promise<string> {
    this.ensureSchema();
    return this.kv.advance(txnId);
  }

  /** Records a key-value transaction without running it. For tests. */
  beginKv(request: KvTxnRequest, requestId: string): string {
    this.ensureSchema();
    return this.ctx.storage.transactionSync(
      () => this.kv.begin(request, requestId).state,
    );
  }

  /**
   * Runs the transfer to its outcome and reports it. Idempotent: calling it
   * again with the same request joins the transaction in progress, or
   * reports the stored outcome.
   *
   * If a shard cannot be reached the result is `unavailable`: the outcome
   * is UNKNOWN to the caller, the alarm keeps working on it, and the caller
   * should retry with the same transfer id.
   */
  async run(
    request: TransferRequest,
    requestId: string,
    by: string | null = null,
  ): Promise<Result<TransferOutcome>> {
    // Date.now() inside a Durable Object only moves on across I/O, which is
    // exactly the granularity wanted here: each phase is I/O.
    const startedAt = Date.now();
    const begun = capture(() =>
      this.ctx.storage.transactionSync(() =>
        this.begin(request, requestId, by),
      ),
    );
    if (!begun.ok) {
      return begun;
    }
    if (approvalRefused(begun.value)) {
      return { ok: false, error: refusedFailure(begun.value) };
    }
    if (begun.value.approval?.state === "pending") {
      // Proposed by a client whose transfers wait for approval: whoever
      // sends the id now joins the wait, and moves nothing meanwhile.
      return { ok: false, error: awaitingFailure() };
    }
    if (begun.value.state === "committed") {
      if (begun.value.lostAccounts.length === legsOf(begun.value).length) {
        return {
          ok: false,
          error: begun.value.failure ?? {
            code: "transfer_not_prepared",
            reason:
              "all legs of the transfer were lost to a restore and not applied",
          },
        };
      }
      return { ok: true, value: { transfer: request, replayed: true } };
    }
    // The recovery path exists before any message is sent: the record is
    // due for recovery (begin), and the alarm is set no later than that.
    // Only storage operations separate this from the record written above,
    // so the two commit together.
    await this.armAlarm();
    const phases = { prepareMs: 0, finishMs: 0 };
    const beginMs = Date.now() - startedAt;

    let final: TxnRecord;
    try {
      final = await this.drive(request.transferId, begun.value.attempt, phases);
    } catch (error) {
      log("warn", "transfer left to the recovery alarm", {
        requestId,
        transferRef: logRef(request.transferId),
        ...errorFields(error),
      });
      return {
        ok: false,
        error: {
          code: "unavailable",
          reason:
            "the transfer is still being processed and its outcome is unknown; retry with the same idempotency key",
        },
      };
    }
    if (final.attempt !== begun.value.attempt) {
      // A newer attempt only starts once this one has aborted, so this
      // attempt applied nothing. Never report the newer attempt's outcome:
      // it may be for different parameters.
      return {
        ok: false,
        error: {
          code: "transfer_in_progress",
          reason:
            "this attempt was aborted and the transfer id has been used again; retry with the same idempotency key to see the current attempt",
        },
      };
    }
    if (awaitingApproval(final)) {
      return { ok: false, error: awaitingFailure() };
    }
    if (final.state === "committed") {
      if (final.lostAccounts.length === legsOf(final).length) {
        return {
          ok: false,
          error: final.failure ?? {
            code: "transfer_not_prepared",
            reason:
              "all legs of the transfer were lost to a restore and not applied",
          },
        };
      }
      const timing: TransferTiming = { beginMs, ...phases };
      return {
        ok: true,
        value: { transfer: request, replayed: final.replayed, timing },
      };
    }
    return {
      ok: false,
      error: final.failure ?? {
        code: "internal",
        reason: "the transfer was aborted without a recorded reason",
      },
    };
  }

  /**
   * Answers a participant that holds a prepared leg and has not heard the
   * decision. Read-only.
   *
   * The asker names the exact leg it holds, attempt included, and is told
   * "commit" only if that leg is a leg of the CURRENT attempt's transfer
   * and that attempt has decided to commit. A hold that does not match the stored
   * transfer is told to abort: committing it would apply a transfer nobody
   * decided. A hold of an earlier attempt that matches the stored transfer
   * exactly is told to commit once the current attempt has decided to: it
   * is the same leg, on a promoted copy restored to before the current
   * attempt adopted it (see below), and waits while that attempt prepares.
   * A leg the commit found lost to a restore is told to abort: a hold of it
   * now is a late prepare, and the leg must not be applied after the
   * transfer was recorded without it.
   *
   * "No record" is answered `unknown`: a record is always written before
   * the first prepare is sent, so a missing record means the transaction
   * is over and forgotten. On a shard that was never rewound that cannot
   * be a commit the asker missed, because a commit removes both holds
   * before the record is ever deleted; a promoted restored copy can hold
   * one, so the asker decides from the other leg's ledger (see
   * Shard.decideForgotten). The same goes for a hold of an attempt from
   * before this record existed (older than `knownSince`): the id was used
   * before, that record was purged, and nothing here says how its attempt
   * ended. Its hold may have been adopted by an attempt of this record
   * that then aborted (holds.ts abortLeg gives it back).
   */
  resolve(leg: TransferLeg): Decision | "unknown" {
    const record = this.read(leg.transferId);
    if (record === null) {
      return "unknown";
    }
    const going: Decision = record.state === "preparing" ? "pending" : "commit";
    const aborted = record.state === "aborting" || record.state === "aborted";
    if (legsOf(record).some((known) => sameLeg(known, leg))) {
      if (aborted || record.lostAccounts.includes(leg.accountId)) {
        return "abort";
      }
      return going;
    }
    if (leg.attempt < record.attempt) {
      const sameTransferLeg = legsOf(record).some((known) =>
        sameLeg({ ...known, attempt: leg.attempt }, leg),
      );
      if (
        sameTransferLeg &&
        !aborted &&
        !record.lostAccounts.includes(leg.accountId)
      ) {
        // The exact leg of the current transfer, held by an earlier attempt
        // (an aborted one, or one of a purged record). A shard that was
        // never rewound holds such a hold only before the current
        // attempt's prepare reaches it, which adopts it (holds.ts
        // prepareLeg); after the attempt decided, the leg is that attempt's
        // hold or its entry, and a late prepare finds the entry and holds
        // nothing. A promoted restored copy, restored to before the
        // adoption, may hold it while lacking the leg. It is the same leg
        // (one per account and transfer id), so it takes the current
        // attempt's decision: committing the hold applies exactly the entry
        // that attempt would have; aborting it would leave the other leg's
        // money moved on one side only.
        return going;
      }
      if (leg.attempt < record.knownSince) {
        return "unknown";
      }
    }
    return "abort";
  }

  /** Returns the stored transaction, or null. For operators and tests. */
  status(transferId: string): TxnRecord | null {
    return this.read(transferId);
  }

  /**
   * Records the intent to run `request` (the first durable step) or checks
   * it against the transaction already stored. Synchronous: the read and
   * the write it leads to cannot be separated by another request.
   *
   * Public so that tests can create a transaction that has been recorded
   * but not yet driven, exactly as a crash right after this step would
   * leave it.
   *
   * @throws DomainError `invalid_request`, `idempotency_conflict`.
   */
  begin(
    request: TransferRequest,
    requestId: string,
    by: string | null = null,
    approval?: ApprovalRequest,
  ): TxnRecord {
    this.ensureSchema();
    validateId(request.transferId, "transferId");
    validateId(request.fromAccount, "fromAccount");
    validateId(request.toAccount, "toAccount");
    validateAmount(request.amount);
    if (request.fromAccount === request.toAccount) {
      throw new DomainError(
        "invalid_request",
        "fromAccount and toAccount must differ",
      );
    }

    const existing = this.read(request.transferId);
    // An aborted attempt applied nothing, so the id may be used again, even
    // for different parameters, as a NEW attempt. Any other state binds the
    // id to its request, and so does an approval refused: a retry is told
    // so, instead of asking the operator again.
    if (
      existing !== null &&
      (existing.state !== "aborted" || approvalRefused(existing))
    ) {
      if (!sameTransfer(existing.transfer, request)) {
        throw new DomainError(
          "idempotency_conflict",
          `transfer ${request.transferId} was already used with different parameters`,
        );
      }
      return existing;
    }
    const attempt = nextAttempt(existing?.attempt ?? 0);
    const now = Date.now();
    this.sql.exec(
      `INSERT OR REPLACE INTO txns
         (transfer_id, from_account, to_account, amount, state, request_id,
          attempt, due_at, known_since, written_by, approval_id,
          approval_state, approval_client, approval_requested_at,
          approval_expires_at, approval_held)
       VALUES (?, ?, ?, ?, 'preparing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      request.transferId,
      request.fromAccount,
      request.toAccount,
      request.amount,
      requestId,
      attempt,
      now + RECOVERY_DELAY_MS,
      existing === null ? attempt : existing.knownSince,
      by,
      approval === undefined ? null : this.newApprovalId(),
      approval === undefined ? null : "pending",
      approval?.client ?? null,
      approval === undefined ? null : now,
      approval === undefined ? null : now + approval.ttlMs,
    );
    return this.require(request.transferId);
  }

  /**
   * Performs one phase of the protocol for the stored transaction and
   * returns its state afterwards. The inline run and the alarm call this in
   * a loop; tests call it to stop between phases.
   *
   * @throws when a shard cannot be reached. The phase can be repeated.
   */
  async advance(
    transferId: string,
    phases?: {
      prepareMs: number;
      finishMs: number;
    },
  ): Promise<TxnState> {
    const record = this.require(transferId);
    const startedAt = Date.now();
    switch (record.state) {
      case "preparing":
        await this.prepare(record);
        if (phases !== undefined) phases.prepareMs += Date.now() - startedAt;
        break;
      case "committing":
        await this.finish(record, "committed");
        if (phases !== undefined) phases.finishMs += Date.now() - startedAt;
        break;
      case "aborting":
        await this.finish(record, "aborted");
        if (phases !== undefined) phases.finishMs += Date.now() - startedAt;
        break;
      case "committed":
      case "aborted":
        break;
    }
    return this.require(transferId).state;
  }

  /**
   * Recovery and cleanup. Looks at every transaction that is due: one that
   * has not finished inline (the caller went away, this object was
   * evicted, a shard was unreachable) has its outstanding phase repeated;
   * a finished one is deleted once its retention time has passed.
   *
   * Never throws: failures are logged, the transaction is given a later
   * due time with exponential backoff, and the alarm is set again.
   */
  override async alarm(): Promise<void> {
    this.alarmAt = null;
    // An object of the deployment's earlier jurisdiction (residency.ts).
    const held = await holdIfStranded(this.ctx, this.env, this.env.COORDINATOR);
    if (held !== null) {
      this.alarmAt = held;
      return;
    }
    this.ensureSchema();
    const now = Date.now();
    const due = this.sql
      .exec<{ transfer_id: string }>(
        `SELECT transfer_id FROM txns WHERE due_at <= ?
         ORDER BY due_at LIMIT ?`,
        now,
        ALARM_BATCH,
      )
      .toArray();
    this.kv.forgetCommitted(now);
    await Promise.all([
      ...due.map((row) => this.recover(row.transfer_id, now)),
      ...this.kv
        .due(now, ALARM_BATCH)
        .map((txnId) => this.kv.recover(txnId, now)),
      ...this.changesets
        .due(now, ALARM_BATCH)
        .map((id) => this.changesets.recover(id, now)),
      ...this.sagas
        .due(now, ALARM_BATCH)
        .map((id) => this.sagas.recover(id, now)),
    ]);
    await this.armAlarm();
  }

  /** The alarm's work on one due transaction. Never throws. */
  private async recover(transferId: string, now: number): Promise<void> {
    const row = this.readRow(transferId);
    if (row === null) {
      return;
    }
    if (isTerminal(row.state)) {
      const purgeAt = row.purge_at ?? now + TXN_RETENTION_MS;
      if (purgeAt <= now) {
        this.sql.exec(
          "DELETE FROM txns WHERE transfer_id = ? AND state = ? AND attempt = ?",
          transferId,
          row.state,
          row.attempt,
        );
      } else {
        this.sql.exec(
          "UPDATE txns SET due_at = ? WHERE transfer_id = ? AND state = ? AND attempt = ?",
          purgeAt,
          transferId,
          row.state,
          row.attempt,
        );
      }
      return;
    }
    if (
      row.state === "preparing" &&
      row.approval_state === "pending" &&
      (row.approval_expires_at ?? 0) <= now
    ) {
      this.refuseApproval(toRecord(row), "expired");
    }
    try {
      const final = await this.drive(transferId, row.attempt);
      if (awaitingApproval(final) && final.approval !== null) {
        this.setDue(transferId, final.attempt, final.approval.expiresAt);
      }
    } catch (error) {
      const attempts = this.noteFailedRecovery(transferId, row.attempt);
      if (attempts === null) {
        return;
      }
      const requestId: string = row.request_id;
      const attemptCount: number = attempts;
      log("warn", "transfer recovery attempt failed", {
        transferRef: logRef(transferId),
        requestId,
        attempts: attemptCount,
        ...errorFields(error),
      });
      this.setDue(
        transferId,
        row.attempt,
        recoveryDueAt(
          Date.now(),
          attempts,
          RECOVERY_DELAY_MS,
          MAX_RECOVERY_DELAY_MS,
        ),
      );
    }
  }

  // The protocol

  /**
   * Advances until the transaction is over; arms the retention alarm.
   *
   * With `attempt`, stops as soon as the stored transaction is no longer
   * that attempt (a newer request reused the aborted id) and returns the
   * newer record, so the caller can tell its own attempt was superseded.
   */
  private async drive(
    transferId: string,
    attempt?: number,
    phases?: { prepareMs: number; finishMs: number },
  ): Promise<TxnRecord> {
    for (;;) {
      const current = this.require(transferId);
      if (attempt !== undefined && current.attempt !== attempt) {
        return current;
      }
      if (awaitingApproval(current)) {
        // Held and waiting: only an operator's decision, or the expiry,
        // moves it on (decideApproval, recover).
        return current;
      }
      // semguard: -typescript/no-await-in-loop -- two-phase commit steps run in order: each advance reads the state the previous one stored
      const state = await this.advance(transferId, phases);
      const now = this.require(transferId);
      if (attempt !== undefined && now.attempt !== attempt) {
        return now;
      }
      if (isTerminal(state)) {
        break;
      }
    }
    // Finished: due again only for deletion. The alarm, set for the
    // recovery check, moves itself on to that when it fires.
    this.sql.exec(
      `UPDATE txns SET due_at = COALESCE(purge_at, ?)
       WHERE transfer_id = ? AND state IN ('committed', 'aborted')`,
      Date.now() + TXN_RETENTION_MS,
      transferId,
    );
    return this.require(transferId);
  }

  /**
   * Phase one: collect both votes, then decide. The decision is written by
   * a compare-and-set on this attempt still `preparing`, so if two runs
   * collect votes at the same time, exactly one decision is recorded and
   * both follow it.
   *
   * A run that loses that race may have prepared a leg AFTER the winner
   * already delivered an abort (its prepare was slower). That hold would
   * otherwise sit, blocking the account's funds, until the shard's in-doubt
   * check. So a losing run that finds this attempt aborting or aborted
   * aborts the legs it prepared itself. The abort only removes a hold of
   * exactly this leg and attempt.
   *
   * A run that finds its attempt superseded by a newer one aborts nothing:
   * the record no longer says how this attempt ended. It may have
   * committed (the newer attempt being the id sent again after the record
   * was purged), and a late abort of it reaching a promoted copy restored
   * to when it held this attempt's leg would drop money the other leg has
   * moved. A hold it left is adopted by the newer attempt's prepare or
   * settled by the in-doubt check.
   */
  private async prepare(record: TxnRecord): Promise<void> {
    const legs = legsOf(record);
    const votes = await Promise.all(
      legs.map((leg) => this.vote(leg, record.requestId)),
    );
    const refusal = votes.find((vote) => !vote.yes);
    const appliedSomewhere = votes.some(
      (vote) => vote.yes && vote.outcome === "applied",
    );
    let wonAbort = false;
    if (refusal !== undefined && !refusal.yes && !appliedSomewhere) {
      wonAbort = this.decide("aborting", refusal.failure, false, record);
    } else if (refusal !== undefined && !refusal.yes) {
      // One leg is in its ledger already: this transfer committed before
      // (an earlier attempt, whose record has been purged), and the other
      // shard, refusing, is a promoted copy restored to before it held its
      // leg. Aborting would not undo the applied leg; committing records
      // the lost leg (finish) where an operator looks for it.
      log("warn", "transfer refused on one leg but applied on the other", {
        transferRef: logRef(record.transfer.transferId),
        requestId: record.requestId,
        failure: refusal.failure.code,
      });
      this.decide("committing", null, false, record);
    } else {
      // Both legs already in the ledger: an earlier run (whose record has
      // since been purged) or the single-shard path committed this transfer.
      const alreadyApplied = votes.every(
        (vote) => vote.yes && vote.outcome === "applied",
      );
      // The approval as it is now, after the votes: an operator may have
      // decided while they were collected. While it is pending, nothing
      // here decides to commit (`hold` waits instead); a rejection or an
      // expiry has already decided aborting, so the decision below does
      // nothing and the abort of this round's legs follows.
      if (alreadyApplied || !this.holdForApproval(record)) {
        this.decide(
          alreadyApplied ? "committed" : "committing",
          null,
          alreadyApplied,
          record,
        );
      }
    }

    const now = this.require(record.transfer.transferId);
    const abortingThisAttempt =
      now.attempt === record.attempt &&
      (now.state === "aborted" || (now.state === "aborting" && !wonAbort));
    if (abortingThisAttempt) {
      await Promise.all(
        legs
          .filter((_, index) => votes[index]?.yes === true)
          .map((leg) => this.abortLeg(leg, record.requestId)),
      );
    }
  }

  /** Delivers an abort for one leg. Idempotent and attempt-aware. */
  private async abortLeg(leg: TransferLeg, requestId: string): Promise<void> {
    await callOwner(this.env, [leg.accountId], (shard) =>
      shard.abortTransfer(leg, requestId),
    );
  }

  /** Asks one shard to prepare its leg and classifies the answer. */
  private async vote(leg: TransferLeg, requestId: string): Promise<Vote> {
    try {
      const outcome = await callOwner(this.env, [leg.accountId], (shard) =>
        shard.prepareTransfer(leg, requestId),
      );
      return { yes: true, outcome };
    } catch (error) {
      if (error instanceof DomainError && NO_VOTE_CODES.has(error.code)) {
        return {
          yes: false,
          failure: { code: error.code, reason: error.message },
        };
      }
      // Unknown outcome: the prepare may or may not have been applied.
      throw error;
    }
  }

  /** The decision point. Only takes effect if this attempt is still `preparing`. */
  private decide(
    state: TxnState,
    failure: Failure | null,
    replayed: boolean,
    record: TxnRecord,
  ): boolean {
    const { rowsWritten } = this.sql.exec(
      `UPDATE txns SET state = ?, failure_code = ?, failure_reason = ?,
                       replayed = ?, purge_at = ?
       WHERE transfer_id = ? AND state = 'preparing' AND attempt = ?`,
      state,
      failure?.code ?? null,
      failure?.reason ?? null,
      replayed ? 1 : 0,
      isTerminal(state) ? Date.now() + TXN_RETENTION_MS : null,
      record.transfer.transferId,
      record.attempt,
    );
    if (rowsWritten > 0) {
      log("info", "transfer decided", {
        transferRef: logRef(record.transfer.transferId),
        requestId: record.requestId,
        decision: state,
        failure: failure?.code,
      });
    }
    return rowsWritten > 0;
  }

  /**
   * Phase two: deliver the decision to both shards, then mark the
   * transaction finished. Runs for as long as it takes; a decided
   * transaction is never abandoned.
   */
  private async finish(
    record: TxnRecord,
    terminal: "committed" | "aborted",
  ): Promise<void> {
    const { transferId } = record.transfer;
    const lost: TransferLeg[] = [];
    await Promise.all(
      legsOf(record).map(async (leg) => {
        try {
          await callOwner(this.env, [leg.accountId], (shard) =>
            terminal === "committed"
              ? shard.commitTransfer(leg, record.requestId)
              : shard.abortTransfer(leg, record.requestId),
          );
        } catch (error) {
          // A leg that voted yes is neither held nor applied: a restored
          // copy put into service in place of its shard (a promotion) was
          // restored to before its prepare. Nothing can bring it back, so
          // repeating the commit for ever would only hide that. The other
          // leg still commits; the deep audit lists the transfer as
          // unpaired, and the runbook says how to put it right.
          if (
            terminal === "committed" &&
            error instanceof DomainError &&
            error.code === "transfer_not_prepared"
          ) {
            lost.push(leg);
            return;
          }
          throw error;
        }
      }),
    );
    const failure: Failure | null =
      lost.length === 0
        ? record.failure
        : {
            code: "transfer_not_prepared",
            reason: `committed, but the leg on ${lost.map((leg) => leg.accountId).join(" and ")} was lost to a restore and not applied`,
          };
    if (lost.length > 0) {
      log("error", "transfer committed with a leg lost to a restore", {
        transferRef: logRef(transferId),
        requestId: record.requestId,
        lostLegs: logRefs(lost.map((leg) => leg.accountId)),
      });
    }
    const { rowsWritten } = this.sql.exec(
      `UPDATE txns SET state = ?, purge_at = ?, failure_code = ?,
                       failure_reason = ?, lost_accounts = ?
       WHERE transfer_id = ? AND state = ? AND attempt = ?`,
      terminal,
      Date.now() + TXN_RETENTION_MS,
      failure?.code ?? null,
      failure?.reason ?? null,
      lost.length === 0
        ? null
        : JSON.stringify(lost.map((leg) => leg.accountId)),
      transferId,
      record.state,
      record.attempt,
    );
    if (rowsWritten > 0) {
      log("info", "transfer finished", {
        transferRef: logRef(transferId),
        requestId: record.requestId,
        state: terminal,
      });
      recordTransfer(
        this.env,
        terminal,
        failure?.code ?? "",
        record.recoveryAttempts,
      );
    }
  }

  // Approvals

  /**
   * Proposes a transfer that waits for an operator's approval: records it
   * with a pending approval, prepares both legs (holds), and answers
   * `pending_approval` once they are held. Idempotent: the same request
   * again answers the same approval, or its outcome once decided (the
   * transfer, a refusal). A refusal from a shard (insufficient funds...)
   * aborts it as any transfer. An id already committed, by any path,
   * answers as a replay.
   */
  async propose(
    request: TransferRequest,
    requestId: string,
    approval: ApprovalRequest,
  ): Promise<Result<ProposeOutcome>> {
    const begun = capture(() =>
      this.ctx.storage.transactionSync(() =>
        this.begin(request, requestId, approval.client, approval),
      ),
    );
    if (!begun.ok) {
      return begun;
    }
    await this.armAlarm();
    let final: TxnRecord;
    try {
      final =
        isTerminal(begun.value.state) || awaitingApproval(begun.value)
          ? begun.value
          : await this.drive(request.transferId, begun.value.attempt);
    } catch (error) {
      log("warn", "proposed transfer left to the recovery alarm", {
        requestId,
        transferRef: logRef(request.transferId),
        ...errorFields(error),
      });
      return {
        ok: false,
        error: {
          code: "unavailable",
          reason:
            "the transfer is still being prepared and its outcome is unknown; retry with the same idempotency key",
        },
      };
    }
    if (final.attempt !== begun.value.attempt) {
      return { ok: false, error: awaitingFailure() };
    }
    return this.proposalOutcome(final, request);
  }

  private proposalOutcome(
    record: TxnRecord,
    request: TransferRequest,
  ): Result<ProposeOutcome> {
    if (record.approval !== null && awaitingApproval(record)) {
      return {
        ok: true,
        value: {
          status: "pending_approval",
          approvalId: record.approval.id,
          transferId: record.transfer.transferId,
          expiresAt: record.approval.expiresAt,
        },
      };
    }
    if (approvalRefused(record)) {
      return { ok: false, error: refusedFailure(record) };
    }
    if (record.state === "committed") {
      if (record.lostAccounts.length === legsOf(record).length) {
        return {
          ok: false,
          error: record.failure ?? {
            code: "transfer_not_prepared",
            reason:
              "all legs of the transfer were lost to a restore and not applied",
          },
        };
      }
      // Approved, or committed before it was ever proposed: either way
      // the caller's request is done.
      return {
        ok: true,
        value: {
          status: "committed",
          transfer: request,
          replayed:
            record.replayed ||
            record.approval === null ||
            record.approval.state === "approved",
        },
      };
    }
    if (record.state === "aborted" || record.state === "aborting") {
      return {
        ok: false,
        error: record.failure ?? {
          code: "internal",
          reason: "the transfer was aborted without a recorded reason",
        },
      };
    }
    // Approved and still being committed (the operator's call runs it).
    return { ok: false, error: awaitingFailure() };
  }

  /**
   * An operator's decision on an approval: approve (before it expires) or
   * reject. Each is a compare-and-set on the approval still pending and
   * its attempt still preparing, so of approve, reject and expiry exactly
   * one takes effect; an approve that comes too late expires it instead.
   * Then drives the transfer to its outcome, as far as it can now (the
   * alarm finishes what it cannot). Idempotent: deciding an approval
   * already decided changes nothing and answers where it stands, with
   * `decided: false`.
   * @returns `not_found` for an approval this object does not know.
   */
  async decideApproval(
    approvalId: string,
    decision: "approve" | "reject",
    requestId: string,
  ): Promise<Result<{ decided: boolean; transfer: TransferStatus }>> {
    this.ensureSchema();
    const found = this.findApproval(approvalId);
    if (found === null) {
      return {
        ok: false,
        error: { code: "not_found", reason: "no such approval" },
      };
    }
    const decided = this.ctx.storage.transactionSync(() => {
      const record = this.require(found);
      if (
        record.state !== "preparing" ||
        record.approval?.state !== "pending"
      ) {
        return false;
      }
      if (record.approval.expiresAt <= Date.now()) {
        this.refuseApproval(record, "expired");
        return false;
      }
      if (decision === "reject") {
        return this.refuseApproval(record, "rejected");
      }
      const { rowsWritten } = this.sql.exec(
        `UPDATE txns SET approval_state = 'approved', due_at = ?
         WHERE transfer_id = ? AND attempt = ? AND state = 'preparing'
           AND approval_state = 'pending' AND approval_expires_at > ?`,
        Date.now() + RECOVERY_DELAY_MS,
        found,
        record.attempt,
        Date.now(),
      );
      return rowsWritten > 0;
    });
    if (decided) {
      log("info", "transfer approval decided", {
        transferRef: logRef(found),
        requestId,
        decision,
      });
    }
    await this.armAlarm();
    const record = this.require(found);
    if (!isTerminal(record.state)) {
      try {
        await this.drive(found, record.attempt);
      } catch (error) {
        // The alarm carries on from where this stopped.
        log("warn", "approved transfer left to the recovery alarm", {
          requestId,
          transferRef: logRef(found),
          ...errorFields(error),
        });
      }
    }
    return {
      ok: true,
      value: { decided, transfer: statusOf(this.require(found)) },
    };
  }

  /** The approvals waiting here, oldest first, 100 at most. Read-only. */
  listApprovals(): TransferStatus[] {
    this.ensureSchema();
    return this.sql
      .exec<{ transfer_id: string }>(
        `SELECT transfer_id FROM txns
         WHERE approval_state = 'pending' AND state = 'preparing'
         ORDER BY approval_requested_at LIMIT ?`,
        PENDING_LIST_LIMIT,
      )
      .toArray()
      .map((row) => statusOf(this.require(row.transfer_id)));
  }

  /** Where one transfer stands, as the API shows it; null if unknown. */
  transferStatus(transferId: string): TransferStatus | null {
    const record = this.read(transferId);
    return record === null ? null : statusOf(record);
  }

  /**
   * Rejects or expires a pending approval: in one step, the approval out
   * of `pending` and the attempt decided aborting, so its holds are
   * released by the ordinary abort. Both compare-and-set; returns whether
   * this call made the change.
   */
  private refuseApproval(
    record: TxnRecord,
    outcome: "rejected" | "expired",
  ): boolean {
    const { rowsWritten } = this.sql.exec(
      `UPDATE txns SET approval_state = ?
       WHERE transfer_id = ? AND attempt = ? AND state = 'preparing'
         AND approval_state = 'pending'`,
      outcome,
      record.transfer.transferId,
      record.attempt,
    );
    if (rowsWritten === 0) {
      return false;
    }
    const refused = this.require(record.transfer.transferId);
    this.decide("aborting", refusedFailure(refused), false, refused);
    this.setDue(refused.transfer.transferId, refused.attempt, Date.now());
    return true;
  }

  /**
   * After both legs said "prepared": while the approval is still pending,
   * marks the legs held and the record due at the expiry, and returns
   * true (no decision now). False when there is no approval or it is
   * pending no longer: the round decides as any other.
   */
  private holdForApproval(record: TxnRecord): boolean {
    const now = this.read(record.transfer.transferId);
    if (
      now === null ||
      now.attempt !== record.attempt ||
      now.approval?.state !== "pending"
    ) {
      return false;
    }
    this.sql.exec(
      `UPDATE txns SET approval_held = 1, due_at = approval_expires_at
       WHERE transfer_id = ? AND attempt = ? AND state = 'preparing'
         AND approval_state = 'pending'`,
      record.transfer.transferId,
      record.attempt,
    );
    return true;
  }

  /** The transfer id an approval belongs to, or null. */
  private findApproval(approvalId: string): string | null {
    return (
      this.sql
        .exec<{ transfer_id: string }>(
          "SELECT transfer_id FROM txns WHERE approval_id = ?",
          approvalId,
        )
        .toArray()[0]?.transfer_id ?? null
    );
  }

  /** This pool object's index, once found (undefined: not looked up yet). */
  private poolIndexFound: number | null | undefined;

  /**
   * This pool object's index. `ctx.id.name` is missing from an instance
   * started by an alarm set before the platform kept names with alarms
   * (2026-03-15), or by a stub made from the id's string, and such an
   * instance keeps serving calls by name; so the index is found by
   * comparing the id with each pool name's, in the deployment's
   * jurisdiction (as residency.ts places an object), once.
   */
  private poolIndex(): number {
    if (this.poolIndexFound === undefined) {
      this.poolIndexFound = this.findPoolIndex();
    }
    if (this.poolIndexFound === null) {
      throw new DomainError(
        "invalid_request",
        "approvals and change sets are kept by the pooled coordinators only",
      );
    }
    return this.poolIndexFound;
  }

  private findPoolIndex(): number | null {
    const named = /^pool#(\d+)$/.exec(this.ctx.id.name ?? "")?.[1];
    if (named !== undefined) {
      return Number(named);
    }
    if (this.ctx.id.name !== undefined) {
      return null;
    }
    for (let index = 0; index < COORDINATOR_POOL_SIZE; index++) {
      if (isCoordinatorNamed(this.env, this.ctx.id, `pool#${index}`)) {
        return index;
      }
    }
    return null;
  }

  /** A new approval id naming this pool object. */
  private newApprovalId(): string {
    return newPooledId("apr", this.poolIndex());
  }

  // Recovery bookkeeping

  /**
   * Counts a failed recovery run. A transaction that is still only
   * preparing after too many of them is aborted (by the same
   * compare-and-set as any other decision), which releases the funds held
   * on the shard that could be reached.
   */
  private noteFailedRecovery(
    transferId: string,
    attempt: number,
  ): number | null {
    const { rowsWritten } = this.sql.exec(
      `UPDATE txns SET recovery_attempts = recovery_attempts + 1
       WHERE transfer_id = ? AND attempt = ? AND state NOT IN ('committed', 'aborted')`,
      transferId,
      attempt,
    );
    if (rowsWritten === 0) {
      return null;
    }
    const record = this.require(transferId);
    if (
      record.attempt === attempt &&
      record.state === "preparing" &&
      record.recoveryAttempts >= MAX_PREPARE_RECOVERY_ATTEMPTS
    ) {
      this.decide(
        "aborting",
        {
          code: "unavailable",
          reason: "a shard could not be reached; the transfer was aborted",
        },
        false,
        record,
      );
    }
    return record.recoveryAttempts;
  }

  // Storage

  /**
   * Creates the schema if it is missing, and brings an object of the
   * earlier scheme up to date. One cheap query when up to date.
   */
  private ensureSchema(): void {
    runMigrations(this.ctx.storage, COORDINATOR_MIGRATIONS);
  }

  /** Sets when the alarm must next look at one unfinished transaction. */
  private setDue(transferId: string, attempt: number, dueAt: number): void {
    this.sql.exec(
      `UPDATE txns SET due_at = ?
       WHERE transfer_id = ? AND attempt = ? AND state NOT IN ('committed', 'aborted')`,
      dueAt,
      transferId,
      attempt,
    );
  }

  /**
   * When the agents' work is next due: change sets, and sagas where their
   * tables exist (coordinator/sagas.ts creates them with an object's first
   * saga). One statement each time, so a transfer re-arming the alarm at
   * each step pays nothing for sagas: until the tables are seen, the
   * change sets' due time and whether the tables exist, together (and
   * where they do, a second statement once, the sagas' due time: an
   * instance fresh after an eviction or a deploy still wakes the sagas
   * it holds); then both due times together.
   */
  private agentsDue(): number | null {
    if (this.sagas.known) {
      return this.sql
        .exec<{ next: number | null }>(
          `SELECT MIN(next) AS next FROM (
             SELECT MIN(due_at) AS next FROM changesets
             UNION ALL SELECT MIN(due_at) AS next FROM sagas
           )`,
        )
        .one().next;
    }
    const found = this.sql
      .exec<{ next: number | null; sagas: number }>(
        `SELECT (SELECT MIN(due_at) FROM changesets) AS next,
           EXISTS (SELECT 1 FROM sqlite_master
             WHERE type = 'table' AND name = 'saga_steps') AS sagas`,
      )
      .one();
    if (found.sagas === 1) {
      this.sagas.learn();
    }
    const sagas = found.sagas === 1 ? this.sagas.nextDue() : null;
    return found.next === null
      ? sagas
      : sagas === null
        ? found.next
        : Math.min(found.next, sagas);
  }

  /**
   * Points the alarm at the earliest due transaction, unless it is known
   * to be set no later than that already. A storage operation, committed
   * with the writes before it.
   */
  private async armAlarm(): Promise<void> {
    this.ensureSchema();
    const transfers = this.sql
      .exec<{ next: number | null }>("SELECT MIN(due_at) AS next FROM txns")
      .one().next;
    const agents = this.agentsDue();
    // Tombstones of committed key-value transactions are forgotten by the
    // alarm too, also once no transaction is left to wake it.
    const due = [
      transfers,
      this.kv.nextDue(),
      this.kv.nextForget(),
      agents,
    ].filter((at): at is number => at !== null);
    const next = due.length === 0 ? null : Math.min(...due);
    const now = Date.now();
    // A fresh instance learns the alarm an earlier one set (a saga's,
    // say), so that it never replaces it with a later one.
    if (this.alarmAt === null && next !== null) {
      this.alarmAt = await this.ctx.storage.getAlarm();
    }
    if (
      next === null ||
      // semguard: -keys-compared-in-sqlite-order -- alarmAt, now, and next are epoch ms, not keys
      (this.alarmAt !== null && this.alarmAt > now && this.alarmAt <= next)
    ) {
      return;
    }
    await this.ctx.storage.setAlarm(next);
    this.alarmAt = next;
  }

  private readRow(transferId: string): TxnRow | null {
    this.ensureSchema();
    return (
      this.sql
        .exec<TxnRow>(
          `SELECT transfer_id, from_account, to_account, amount, state,
                  failure_code, failure_reason, replayed, request_id,
                  recovery_attempts, purge_at, attempt, known_since,
                  lost_accounts, written_by, approval_id, approval_state,
                  approval_client, approval_requested_at,
                  approval_expires_at, approval_held
           FROM txns WHERE transfer_id = ?`,
          transferId,
        )
        .toArray()[0] ?? null
    );
  }

  private read(transferId: string): TxnRecord | null {
    const row = this.readRow(transferId);
    return row === null ? null : toRecord(row);
  }

  private require(transferId: string): TxnRecord {
    const record = this.read(transferId);
    if (record === null) {
      throw new Error(
        `no transaction ${logRef(transferId)} (logRef) is recorded here`,
      );
    }
    return record;
  }
}
