/**
 * The Coordinator's transfers: two-phase commit for cross-shard transfers
 * over the two accounts' shards, the single place where a transfer's
 * outcome is decided. The first class of the Coordinator's chain (see
 * coordinator.ts). Each transfer id belongs to exactly one coordinator
 * object, one of a fixed pool (see coordinatorName), which keeps one
 * record per transfer.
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
 * A transfer that waits for an operator's approval follows the same
 * protocol, with one more condition on the decision: see approvals.ts.
 */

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
  drive,
  isTerminal,
  runPhase,
  type TwoPhaseEngine,
  type TwoPhaseState,
} from "./two-phase";
import { recordTransfer } from "../core/observability";
import { recoveryDueAt } from "../core/retry";
import { callOwner } from "../cluster/router";
import { validateAmount, validateId } from "../core/validation";

/** The stages of a transaction. See the module comment. */
export type TxnState = TwoPhaseState;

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
export const MAX_RECOVERY_DELAY_MS = 60_000;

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

/** How many coordinator objects share the transfers. */
export const COORDINATOR_POOL_SIZE = 64;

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
export function awaitingFailure(): Failure {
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
export function awaitingApproval(record: TxnRecord): boolean {
  return (
    record.state === "preparing" &&
    record.approval?.state === "pending" &&
    record.approval.held
  );
}

/** Whether an operator rejected the approval, or it expired. */
export function approvalRefused(record: TxnRecord): boolean {
  return (
    record.approval?.state === "rejected" ||
    record.approval?.state === "expired"
  );
}

/** The failure a refused approval answers a retry of its transfer with. */
export function refusedFailure(record: TxnRecord): Failure {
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

function sameTransfer(a: TransferRequest, b: TransferRequest): boolean {
  return (
    a.transferId === b.transferId &&
    a.fromAccount === b.fromAccount &&
    a.toAccount === b.toAccount &&
    a.amount === b.amount
  );
}

/** The two legs of an attempt: the debit first, then the credit. */
export function legsOf(record: TxnRecord): [TransferLeg, TransferLeg] {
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

/**
 * Transfers' two-phase commit and its recovery: one class of the
 * Coordinator's chain (see coordinator.ts); abstract, like all but the
 * last. The approval hooks (`newApprovalId`, `holdForApproval`,
 * `refuseApproval`) are approvals.ts's; `armAlarm` is coordinator.ts's,
 * which knows every engine's due work.
 */
export abstract class CoordinatorTransfers extends DurableObject<Cloudflare.Env> {
  protected readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
  }

  /**
   * Points the alarm at the earliest due work (coordinator.ts). A storage
   * operation, committed with the writes before it.
   */
  protected abstract armAlarm(): Promise<void>;

  /** A new approval id naming this pool object (approvals.ts). */
  protected abstract newApprovalId(): string;

  /**
   * After both legs said "prepared": whether the round waits for an
   * operator's approval instead of deciding (approvals.ts).
   */
  protected abstract holdForApproval(record: TxnRecord): boolean;

  /** Rejects or expires a pending approval (approvals.ts). */
  protected abstract refuseApproval(
    record: TxnRecord,
    outcome: "rejected" | "expired",
  ): boolean;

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
      if (begun.value.state === "aborting") {
        // Given up on before it was decided: it waits for nobody.
        return {
          ok: false,
          error: {
            code: "transfer_in_progress",
            reason:
              "the transfer is being aborted; retry with the same idempotency key to see how it ended",
          },
        };
      }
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
    return (
      await runPhase(
        this.phasesOf(transferId, phases),
        this.require(transferId),
      )
    ).state;
  }

  /**
   * The transfer's part of the shared driver (two-phase.ts). With
   * `phases`, each phase's time is added to it.
   */
  private phasesOf(
    transferId: string,
    phases?: { prepareMs: number; finishMs: number },
  ): TwoPhaseEngine<TxnRecord> {
    return {
      read: () => this.require(transferId),
      prepare: async (record) => {
        const startedAt = Date.now();
        await this.prepare(record);
        if (phases !== undefined) phases.prepareMs += Date.now() - startedAt;
      },
      finish: async (record, terminal) => {
        const startedAt = Date.now();
        await this.finish(record, terminal);
        if (phases !== undefined) phases.finishMs += Date.now() - startedAt;
      },
      // Held and waiting: only an operator's decision, or the expiry,
      // moves it on (decideApproval, recover).
      held: awaitingApproval,
      ended: () => {
        // Finished: due again only for deletion. The alarm, set for the
        // recovery check, moves itself on to that when it fires.
        this.sql.exec(
          `UPDATE txns SET due_at = COALESCE(purge_at, ?)
           WHERE transfer_id = ? AND state IN ('committed', 'aborted')`,
          Date.now() + TXN_RETENTION_MS,
          transferId,
        );
      },
    };
  }

  /** The alarm's work on one due transaction. Never throws. */
  protected async recover(transferId: string, now: number): Promise<void> {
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
   * Advances until the transaction is over; arms the retention alarm. With
   * `attempt`, returns the newer record as soon as a newer attempt took
   * this id (two-phase.ts drive).
   */
  protected async drive(
    transferId: string,
    attempt?: number,
    phases?: { prepareMs: number; finishMs: number },
  ): Promise<TxnRecord> {
    return await drive(this.phasesOf(transferId, phases), attempt);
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
  protected decide(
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

  /** Sets when the alarm must next look at one unfinished transaction. */
  protected setDue(transferId: string, attempt: number, dueAt: number): void {
    this.sql.exec(
      `UPDATE txns SET due_at = ?
       WHERE transfer_id = ? AND attempt = ? AND state NOT IN ('committed', 'aborted')`,
      dueAt,
      transferId,
      attempt,
    );
  }

  private readRow(transferId: string): TxnRow | null {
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

  protected read(transferId: string): TxnRecord | null {
    const row = this.readRow(transferId);
    return row === null ? null : toRecord(row);
  }

  protected require(transferId: string): TxnRecord {
    const record = this.read(transferId);
    if (record === null) {
      throw new Error(
        `no transaction ${logRef(transferId)} (logRef) is recorded here`,
      );
    }
    return record;
  }
}
