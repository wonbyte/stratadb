/**
 * Change sets: key-value writes an agent stages for an operator to
 * review (src/routes/changesets.ts), kept in the pooled Coordinator
 * objects beside transfers and multi-slot commits.
 *
 * Why here: a change set needs one durable place that decides its one
 * outcome by compare-and-set, an alarm for its expiry, and, once
 * approved, a commit that may span slots and must be finished even if
 * the operator's request goes away. The coordinators already do all
 * three for approvals and multi-slot commits (approvals.ts,
 * kv-commits.ts); a change set's commit runs in the same object, by the
 * same engine. The pool spreads change sets by their Idempotency-Key, and
 * a change set's id names its object, as an approval's does.
 *
 *   pending   staged: nothing written, nothing locked
 *     | approve (before expiresAt) -> approved   the commit runs
 *     | approve (at or after it)   -> expired
 *     | reject                     -> rejected   (terminal)
 *     | the alarm at expiresAt     -> expired    (terminal)
 *   approved  the commit, repeated until it has an outcome:
 *     | committed                  -> applied    (terminal)
 *     | a key changed since staged -> conflicted (terminal)
 *     | the proposer's credential lapsed, its client is suspended or
 *     |   OAuth is off for the grant that proposed it: applied if the
 *     |   commit is in already, else conflicted, nothing written
 *     | no outcome while the commit's record is sure to be kept
 *     |   (CHANGESET_RESEND_LIMIT_MS) -> applied, with a failure: not
 *     |   confirmed, for an operator to check the keys
 *
 * Each decision is a compare-and-set on the state still `pending`, in one
 * synchronous storage transaction, so exactly one of approve, reject and
 * expiry takes effect. The commit is ONE commit of every staged write,
 * conditioned on every written key still being at the version the diff
 * showed (null: still absent), under the idempotency key
 * `@@changeset:<id>` (no client can send a key starting with `@`): run
 * again after a failure whose outcome is unknown, it replays the first
 * attempt if that was applied, and otherwise applies only if nothing
 * changed. So the writes are applied at most once, all or none, and never
 * over a later write. It records the proposing client as the writer.
 * specs/changeset.spock models it.
 *
 * Bounded: at most MAX_CHANGESET_WRITES writes of at most 64 KiB each
 * (the commit's limits; large values are refused when staged), at most
 * MAX_PENDING_PER_OBJECT pending in one object (so 4,096 in the pool),
 * values deleted once the outcome is known, and records deleted
 * CHANGESET_RETENTION_MS after it.
 */

import { PENDING_LIST_LIMIT } from "../core/limits";
import { newPooledId, pooledIdPattern, validatePooledId } from "../core/ids";
import {
  admitAtGate,
  credentialStanding,
  finishAtGate,
  type GateFacts,
} from "./gate";
import {
  parseRecordedCredential,
  startedBy,
  type CredentialLapse,
  type RecordedCredential,
} from "../core/credentials";
import { bindingOf, type ClientBinding } from "../core/client-id";
import {
  capture,
  DomainError,
  isMissingMethod,
  type ErrorCode,
  type Failure,
  type Result,
} from "../core/errors";
import { errorFields, log, logRef } from "../core/log";
import type { Migration } from "../core/migrations";
import { recoveryDueAt } from "../core/retry";
import { callEachSlotPart, callOwner } from "../cluster/router";
import type { FieldDiff } from "../core/json-diff";
import {
  CLIENT_KEY_RETENTION_MS,
  keysOf,
  MAX_TXN_WRITES,
  type KvRead,
  type KvWrite,
} from "../kv/kv";
import { isContention } from "../kv/txn";
import { slotOf } from "../slots/partition";
import {
  commitAs,
  type KvTxnOutcome,
  type KvTxnRequest,
  type KvTxnState,
} from "./kv-commits";

/** The entry of an apply the recovery alarm runs, an operator's approval's. */
function recoveryFacts(requestId: string, keys: number): GateFacts {
  return {
    route: "/admin",
    method: "POST",
    requestId,
    clientRequestId: null,
    idempotencyKeyRef: null,
    auth: "admin-token",
    tokenId: null,
    grantId: null,
    keys,
  };
}

/** Most writes one change set stages: one commit's. */
export const MAX_CHANGESET_WRITES = MAX_TXN_WRITES;

export {
  DEFAULT_CHANGESET_TTL_SECONDS,
  MAX_CHANGESET_TTL_SECONDS,
  MIN_CHANGESET_TTL_SECONDS,
} from "../core/limits";

/** Pending change sets one coordinator object keeps, at most. */
export const MAX_PENDING_PER_OBJECT = 64;

/** How long a decided change set's record is kept. */
export const CHANGESET_RETENTION_MS = 24 * 60 * 60 * 1_000;

/**
 * How long after its approval a change set's commit is sent, or taken
 * for not written when no record of it is found: an hour less than the
 * shards keep that record (CLIENT_KEY_RETENTION_MS), as a saga's step is
 * (saga-types.ts SAGA_RESEND_LIMIT_MS). Counted from the approval, which
 * comes before the first send, so never too long. After it, a commit
 * whose answer was lost could find neither its record nor its keys
 * unchanged, changed by itself, and would end `conflicted` with its
 * writes in.
 */
export const CHANGESET_RESEND_LIMIT_MS =
  CLIENT_KEY_RETENTION_MS - 60 * 60 * 1_000;

/** How soon the alarm takes over an approved commit left unfinished. */
const APPLY_RECOVERY_DELAY_MS = 5_000;
const MAX_APPLY_RECOVERY_DELAY_MS = 60_000;
/** How long a change set being applied is not due for the alarm. */
const APPLY_LEASE_MS = 30_000;

/** A change set id: the pool object's index, then 24 random hex digits. */
export const CHANGESET_ID_PATTERN = pooledIdPattern("cs");

/** Where a change set stands. */
export type ChangesetState =
  "pending" | "approved" | "applied" | "rejected" | "expired" | "conflicted";

/** A preview of a value: its size and its start. */
export interface ValuePreview {
  /** Its size in UTF-8 bytes. */
  readonly size: number;
  /** Its first characters; absent for a large value (R2). */
  readonly preview?: string;
  /** Whether the preview is shorter than the value. */
  readonly truncated?: boolean;
  /** A large value, kept in R2: described, never previewed. */
  readonly large?: true;
  /** A staged value's time-to-live, in seconds, from when it is applied. */
  readonly ttl?: number;
}

/** A schema warning of one staged value (worker/schemas.ts candidates). */
export interface DiffWarning {
  readonly path: string;
  readonly keyword: string;
  readonly message: string;
}

/** One key of a change set as reviewers see it. */
export interface DiffEntry {
  readonly key: string;
  readonly op: "put" | "delete";
  /**
   * What the write does to the key as it was when staged: `created` (a
   * put of an absent key), `updated` (a put over a value), `deleted`, or
   * `none` (a delete of an absent key).
   */
  readonly change: "created" | "updated" | "deleted" | "none";
  /**
   * An update of a JSON object or array by one of the same kind: the
   * parts it adds, removes or changes (core/json-diff.ts, bounded).
   */
  readonly fields?: FieldDiff;
  /** The value's violations of its prefix's candidate schema. */
  readonly schemaWarnings?: readonly DiffWarning[];
  /** Its version when staged (null: absent); the commit requires it. */
  readonly version: number | null;
  /** Its value when staged; null when absent. */
  readonly current: ValuePreview | null;
  /** What it becomes; null for a delete. */
  readonly proposed: ValuePreview | null;
}

/** One staged write, with its value. */
export interface StagedWrite {
  readonly key: string;
  /** null deletes the key. */
  readonly value: string | null;
  /** Time-to-live, in milliseconds from the commit; null for none. */
  readonly ttlMs: number | null;
  /** The version the diff showed; null for absent. */
  readonly version: number | null;
  /**
   * For a key read absent: the slot sequence it was read at, and held
   * from (kv.ts holdAbsent). The commit then also requires it never
   * written since (KvRead.since). A branch's proposal gives the snapshot
   * of its freeze (kv/branches.ts holdProposed). Absent from an older
   * Worker or shard: absent at the commit is enough, as before.
   */
  readonly since?: number;
}

/** What the Worker hands a coordinator to stage. */
export interface ChangesetProposal {
  /**
   * Where it was proposed from: `branch:<id>` for a branch's proposal
   * (routes/branches.ts), `direct` for POST /changesets. Absent from an
   * older Worker: stored as unknown, which a discard counts as possibly
   * the branch's own (`reserveDiscard`).
   */
  readonly proposedFrom?: string;
  readonly client: string;
  /**
   * The proposer's credential, checked again before an approved change
   * set is applied (`credentialLapse`): a client deleted or created again,
   * a minted token revoked or expired, an OAuth grant revoked or an
   * `API_TOKEN` value rotated away since gets nothing applied. Absent from
   * an older Worker: stored as none, and not checked, as before.
   */
  readonly credential?: RecordedCredential;
  /** The client-scoped Idempotency-Key (scope.ts storedIdempotencyKey). */
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly ttlMs: number;
  readonly writes: readonly StagedWrite[];
  readonly diff: readonly DiffEntry[];
}

/** A change set as the API shows it. Never its values but the previews. */
export interface ChangesetView {
  readonly id: string;
  readonly client: string;
  readonly state: ChangesetState;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly decidedAt: number | null;
  readonly diff: readonly DiffEntry[];
  /** Applied: each written key's new version. */
  readonly versions?: Readonly<Record<string, number | null>>;
  /** Conflicted: the keys that changed since they were staged. */
  readonly changed?: readonly {
    readonly key: string;
    readonly staged: number | null;
    readonly now: number | null;
  }[];
  /**
   * Conflicted for another reason than a changed key; or applied with
   * `transaction_not_prepared`: the commit across slots was decided, but
   * the record of some or every part is gone (expired, or a restored copy
   * rolled back to before its prepare), or no outcome was learned while
   * the commit's record was sure to be kept (CHANGESET_RESEND_LIMIT_MS).
   * The keys' versions are then null and their writes are not confirmed:
   * read the keys to check.
   */
  readonly failure?: { readonly code: string; readonly reason: string };
  /** The operator's note with the decision, for the agent; null for none. */
  readonly note: string | null;
}

/** A change set with its staged writes, for the operator's review. */
export interface ChangesetReview extends ChangesetView {
  /** The staged writes with their whole values; empty once decided. */
  readonly writes: readonly StagedWrite[];
}

/**
 * A change set id, as a path names it.
 * @throws DomainError `not_found` for one that cannot name a change set.
 */
export function validateChangesetId(id: string): string {
  return validatePooledId(CHANGESET_ID_PATTERN, id, "change set");
}

/**
 * How long a discarded branch proposal's key stays refused here
 * (`reserveDiscard`): long enough for any request of that proposal
 * still in flight, as the branch's own grace (src/kv/branches.ts
 * PROPOSING_GRACE_MS, the same hour).
 */
export const DISCARD_HOLD_MS = 3_600_000;

/**
 * The coordinator migration that records where a change set was proposed
 * from (version 12; ChangesetProposal.proposedFrom): a nullable column, which
 * code from before never names. NULL for rows staged before it.
 */
export const PROPOSED_FROM_MIGRATION: Migration["statements"] = [
  "ALTER TABLE changesets ADD COLUMN proposed_from TEXT",
];

/**
 * The coordinator migration that keeps where each absent key was read
 * (version 13; StagedWrite.since): a nullable column, which code from
 * before never names; a row it stages commits as before.
 */
export const WRITE_SINCE_MIGRATION: Migration["statements"] = [
  "ALTER TABLE changeset_writes ADD COLUMN since INTEGER",
];

/**
 * The coordinator migration that adds discarded proposals' keys
 * (version 11): a new table only, which code from before ignores.
 */
export const DISCARDS_MIGRATION: Migration["statements"] = [
  `CREATE TABLE changeset_discards (
     idempotency_key TEXT NOT NULL,
     client TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     PRIMARY KEY (idempotency_key, client)
   ) WITHOUT ROWID`,
  `CREATE INDEX changeset_discards_by_expiry
   ON changeset_discards (expires_at)`,
];

/**
 * The coordinator migration that keeps the proposer's credential (version
 * 14; ChangesetProposal.credential): a nullable column, which code from
 * before never names; a row it stages has none, and is applied unchecked,
 * as before (expand-then-contract).
 */
export const CREDENTIAL_MIGRATION: Migration["statements"] = [
  "ALTER TABLE changesets ADD COLUMN credential TEXT",
];

/** The coordinator migration that adds change sets (version 10). */
export const CHANGESETS_MIGRATION: Migration["statements"] = [
  `CREATE TABLE changesets (
     id TEXT PRIMARY KEY,
     client TEXT NOT NULL,
     idempotency_key TEXT NOT NULL UNIQUE,
     fingerprint TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'applied',
       'rejected', 'expired', 'conflicted')),
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     decided_at INTEGER,
     diff TEXT NOT NULL,
     result TEXT,
     attempts INTEGER NOT NULL DEFAULT 0,
     due_at INTEGER,
     note TEXT
   )`,
  `CREATE INDEX changesets_by_due ON changesets (due_at)
   WHERE due_at IS NOT NULL`,
  `CREATE INDEX changesets_by_state ON changesets (state, created_at)`,
  // One row per staged write; deleted once the outcome is known.
  `CREATE TABLE changeset_writes (
     changeset_id TEXT NOT NULL,
     idx INTEGER NOT NULL,
     key TEXT NOT NULL,
     value TEXT,
     ttl_ms INTEGER,
     version INTEGER,
     PRIMARY KEY (changeset_id, idx)
   ) WITHOUT ROWID`,
];

type ChangesetRow = {
  id: string;
  client: string;
  idempotency_key: string;
  fingerprint: string;
  state: ChangesetState;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  diff: string;
  result: string | null;
  attempts: number;
  note: string | null;
  /** JSON of a RecordedCredential; null when staged by an older Worker. */
  credential?: string | null;
};

type WriteRow = {
  key: string;
  value: string | null;
  ttl_ms: number | null;
  version: number | null;
  since: number | null;
};

/** Commit failures that are a definite "no": the change set conflicted. */
const DEFINITE_FAILURES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "transaction_conflict",
  "precondition_failed",
  "invalid_request",
  "idempotency_conflict",
  "keys_not_colocated",
  "payload_too_large",
  "lease_lost",
  // The proposer is suspended (a shard refused its commit, or its gate
  // refused the apply, I45): nothing was applied, nothing is held.
  "client_suspended",
]);

/** A change set's commit: each key's version, and why some are unknown. */
interface Committed {
  readonly versions: Record<string, number | null>;
  readonly failure?: { readonly code: string; readonly reason: string };
}

/**
 * A commit refused for its own key: under `@@changeset:<id>`, which no
 * client can send and which carries one fingerprint, the only record that
 * refuses it is the stand-in a release while the client was suspended
 * left on its shard (settleRefused; kv.ts settleCommitKey). The change
 * set then ends as that release meant: `client_suspended`.
 */
function settledOrAs(
  error: DomainError,
  id: string,
  requestId: string,
): DomainError {
  if (error.code !== "idempotency_conflict") {
    return error;
  }
  // The shard's own answer, kept in the log: the change set shows only
  // what it means. Its code only: a domain error's reason is not logged
  // (errorFields), as it may name what the request carried (G1).
  const errorCode: ErrorCode = error.code;
  log("warn", "change set commit refused by its settled key", {
    requestId,
    changesetRef: logRef(id),
    errorCode,
  });
  return new DomainError(
    "client_suspended",
    "the change set's commit was settled as not applied while its client was suspended",
  );
}

function isTerminal(state: ChangesetState): boolean {
  return (
    state === "applied" ||
    state === "rejected" ||
    state === "expired" ||
    state === "conflicted"
  );
}

/** The client a proposal's credential names; undefined for none sent. */
function callerOf(
  credential: RecordedCredential | undefined,
): ClientBinding | undefined {
  return credential === undefined
    ? undefined
    : bindingOf(credential.clientId, credential.clientCreatedAt);
}

/** The idempotency key of a change set's commit. */
export function changesetCommitKey(id: string): string {
  return `@@changeset:${id}`;
}

/**
 * The key a change set is stored under when another client's holds its
 * Idempotency-Key: clients without key prefixes send theirs as they are
 * (worker/scope.ts storedIdempotencyKey), and the column is unique across
 * clients. No client can send a key starting with "@". The plain key is
 * used whenever it is free, and is where code from before looks.
 */
function ownKey(client: string, idempotencyKey: string): string {
  return `@@client:${client}:${idempotencyKey}`;
}

/**
 * The change sets of one coordinator object. Storage is synchronous;
 * `apply` and `recover` call the shards (or, for a commit across slots,
 * `runKv`, this object's own multi-slot engine).
 */
export class ChangesetEngine {
  private readonly sql: SqlStorage;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly env: Cloudflare.Env,
    private readonly poolIndex: () => number,
    private readonly runKv: (
      request: KvTxnRequest,
      requestId: string,
    ) => Promise<Result<KvTxnOutcome>>,
    private readonly settleKv: (
      txnId: string,
      failure: Failure,
    ) => Promise<KvTxnState | null>,
  ) {
    this.sql = storage.sql;
  }

  /**
   * The change sets whose commit runs in this object now. In memory: an
   * eviction ends the runs with it.
   */
  private readonly applying = new Set<string>();

  /**
   * Stages a change set, or answers the one its Idempotency-Key staged.
   * `replayed` says which.
   */
  propose(
    proposal: ChangesetProposal,
  ): Result<{ changeset: ChangesetView; replayed: boolean }> {
    return capture(() =>
      this.storage.transactionSync(() => {
        const own = ownKey(proposal.client, proposal.idempotencyKey);
        const stored = this.sql
          .exec<ChangesetRow>(
            `SELECT * FROM changesets WHERE idempotency_key IN (?, ?)
             ORDER BY client = ? DESC`,
            proposal.idempotencyKey,
            own,
            proposal.client,
          )
          .toArray();
        // This client's own first, if it staged one.
        const [existing] = stored;
        if (existing?.client === proposal.client) {
          if (
            existing.fingerprint !== proposal.fingerprint ||
            // An earlier client of the name staged it: not this one's.
            !startedBy(existing.credential, callerOf(proposal.credential))
          ) {
            throw new DomainError(
              "idempotency_conflict",
              "that Idempotency-Key staged a different change set",
            );
          }
          return { changeset: viewOf(existing), replayed: true };
        }
        const discarded =
          this.sql
            .exec(
              `SELECT 1 FROM changeset_discards
               WHERE idempotency_key = ? AND client = ? AND expires_at > ?`,
              proposal.idempotencyKey,
              proposal.client,
              Date.now(),
            )
            .toArray().length > 0;
        if (discarded) {
          throw new DomainError(
            "idempotency_conflict",
            "the branch this Idempotency-Key proposed was discarded; nothing was staged",
          );
        }
        const pending = this.sql
          .exec<{ count: number }>(
            "SELECT COUNT(*) AS count FROM changesets WHERE state = 'pending'",
          )
          .one().count;
        if (pending >= MAX_PENDING_PER_OBJECT) {
          throw new DomainError(
            "rate_limited",
            "too many change sets wait for review; retry once an operator has decided some",
          );
        }
        const id = this.newId();
        const now = Date.now();
        const expiresAt = now + proposal.ttlMs;
        this.sql.exec(
          `INSERT INTO changesets (id, client, idempotency_key, fingerprint,
             state, created_at, expires_at, diff, due_at, proposed_from,
             credential)
           VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
          id,
          proposal.client,
          // Taken, by another client's: kept beside it.
          stored.length > 0 ? own : proposal.idempotencyKey,
          proposal.fingerprint,
          now,
          expiresAt,
          JSON.stringify(proposal.diff),
          expiresAt,
          proposal.proposedFrom ?? null,
          proposal.credential === undefined
            ? null
            : JSON.stringify(proposal.credential),
        );
        proposal.writes.forEach((write, index) => {
          this.sql.exec(
            `INSERT INTO changeset_writes
               (changeset_id, idx, key, value, ttl_ms, version, since)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            id,
            index,
            write.key,
            write.value,
            write.ttlMs,
            write.version,
            write.version === null ? (write.since ?? null) : null,
          );
        });
        return { changeset: this.require(id), replayed: false };
      }),
    );
  }

  /**
   * Reserves `client`'s `idempotencyKey` for a discard of the branch
   * being proposed under it (routes/branches.ts): false when a change
   * set of the client's is staged under the key (the branch must be
   * followed, not discarded); otherwise, in the same step, the key is
   * held for DISCARD_HOLD_MS so that `propose` refuses it, and a
   * proposal still in flight can no longer stage. Repeating it answers
   * the same. Another client's change set under the key does not count:
   * this client's proposal never replays it; nor, with `caller`,
   * does one an earlier client of the name staged. Nor, with `branch`,
   * does one proposed from elsewhere (POST /changesets, or another
   * branch, by where it was proposed from), which the client staged under a key it used
   * again: the branch's proposal could never replay that either. One of
   * unknown provenance (staged by code from before it was kept) counts.
   */
  reserveDiscard(
    idempotencyKey: string,
    client: string,
    now: number,
    branch?: string,
    caller?: ClientBinding,
  ): boolean {
    return this.storage.transactionSync(() => {
      this.sql.exec(
        `DELETE FROM changeset_discards WHERE (idempotency_key, client) IN
           (SELECT idempotency_key, client FROM changeset_discards
            WHERE expires_at <= ? ORDER BY expires_at LIMIT 16)`,
        now,
      );
      const staged = this.sql
        .exec<{ proposed_from: string | null; credential: string | null }>(
          "SELECT proposed_from, credential FROM changesets WHERE idempotency_key IN (?, ?) AND client = ?",
          idempotencyKey,
          ownKey(client, idempotencyKey),
          client,
        )
        .toArray()
        .some(
          ({ proposed_from: from, credential }) =>
            startedBy(credential, caller) &&
            (branch === undefined ||
              from === null ||
              from === `branch:${branch}`),
        );
      if (staged) {
        return false;
      }
      this.sql.exec(
        `INSERT INTO changeset_discards (idempotency_key, client, expires_at)
         VALUES (?, ?, ?)
         ON CONFLICT (idempotency_key, client) DO UPDATE
         SET expires_at = MAX(expires_at, excluded.expires_at)`,
        idempotencyKey,
        client,
        now + DISCARD_HOLD_MS,
      );
      return true;
    });
  }

  /**
   * One change set; with `client`, only that client's (null otherwise,
   * so an id of another client's reveals nothing), and with `caller`, not
   * one an earlier client of its name staged.
   */
  view(
    id: string,
    client: string | null,
    caller?: ClientBinding,
  ): ChangesetView | null {
    const row = this.row(id);
    if (
      row === null ||
      (client !== null && row.client !== client) ||
      !startedBy(row.credential, caller)
    ) {
      return null;
    }
    return viewOf(row);
  }

  /** One change set with its staged values, for the operator. */
  review(id: string): ChangesetReview | null {
    const row = this.row(id);
    // Where an absent key was read is this object's own, not the review's.
    return row === null
      ? null
      : {
          ...viewOf(row),
          writes: this.writes(id).map(({ key, value, ttlMs, version }) => ({
            key,
            value,
            ttlMs,
            version,
          })),
        };
  }

  /** The pending and approved change sets, oldest first. */
  list(): ChangesetView[] {
    return this.sql
      .exec<ChangesetRow>(
        `SELECT * FROM changesets WHERE state IN ('pending', 'approved')
         ORDER BY created_at LIMIT ?`,
        PENDING_LIST_LIMIT,
      )
      .toArray()
      .map(viewOf);
  }

  /**
   * An operator's decision: a compare-and-set on the change set still
   * pending, in one synchronous transaction, so of approve, reject and
   * expiry exactly one takes effect; an approve at or after `expiresAt`
   * expires it instead. The note is kept only with the decision that
   * took effect. Returns whether this call decided it.
   * @throws DomainError `not_found`.
   */
  decide(
    id: string,
    decision: "approve" | "reject",
    note: string | null,
  ): boolean {
    return this.storage.transactionSync(() => {
      const row = this.row(id);
      if (row === null) {
        throw new DomainError("not_found", "no such change set");
      }
      if (row.state !== "pending") {
        return false;
      }
      const now = Date.now();
      if (row.expires_at <= now) {
        this.end(id, "pending", "expired", null);
        return false;
      }
      if (decision === "reject") {
        const decided = this.end(id, "pending", "rejected", null);
        if (decided) {
          this.sql.exec(
            "UPDATE changesets SET note = ? WHERE id = ?",
            note,
            id,
          );
        }
        return decided;
      }
      const { rowsWritten } = this.sql.exec(
        `UPDATE changesets SET state = 'approved', decided_at = ?, due_at = ?,
           note = ?
         WHERE id = ? AND state = 'pending' AND expires_at > ?`,
        now,
        now + APPLY_RECOVERY_DELAY_MS,
        note,
        id,
        now,
      );
      return rowsWritten > 0;
    });
  }

  /**
   * Runs an approved change set's commit, once more, through its
   * proposer's gate (I45): a ticket of the proposer's Budget object is
   * taken before the commit and given back with its outcome (the entry of
   * the proposer's activity log), so the suspension check and the commit
   * are one admission, which `suspend` waits for, and a suspension that
   * comes after an operator's check is not missed. A proposer suspended
   * by then gets nothing applied that was not decided already
   * (`settleRefused`), nor one whose credential no longer stands. Applied or a definite refusal ends it; an
   * unknown outcome (the gate or a shard not reached) leaves it approved,
   * due again after a backoff (the alarm repeats it): it fails closed.
   * One run at a time per change set in this object. Never throws.
   * `facts`: the operator's request, for the log entry; the alarm's run
   * has its own.
   */
  async apply(
    id: string,
    requestId: string,
    facts: GateFacts | null = null,
  ): Promise<void> {
    const row = this.row(id);
    if (row === null || row.state !== "approved") {
      return;
    }
    if (this.applying.has(id)) {
      // Being applied by another call, which settles it or sets when it
      // is due again. Until then it is not due: left due in the past, the
      // alarm would fire, find it running and fire again, in a loop, for
      // as long as that apply takes.
      const now = Date.now();
      this.sql.exec(
        `UPDATE changesets SET due_at = ?
         WHERE id = ? AND state = 'approved' AND due_at < ?`,
        now + APPLY_LEASE_MS,
        id,
        now + APPLY_LEASE_MS,
      );
      return;
    }
    this.applying.add(id);
    try {
      await this.applyOnce(row, requestId, facts);
    } finally {
      this.applying.delete(id);
    }
  }

  private async applyOnce(
    row: ChangesetRow,
    requestId: string,
    facts: GateFacts | null,
  ): Promise<void> {
    const id = row.id;
    const writes = this.writes(id);
    // An absent key read with its sequence: absent now, and never written
    // since (kv.ts writtenSince), not merely absent again.
    const reads: KvRead[] = writes.map((write) => ({
      key: write.key,
      version: write.version,
      ...(write.since === undefined ? {} : { since: write.since }),
    }));
    // A time-to-live counts from the commit, not from the staging.
    const now = Date.now();
    const kvWrites: KvWrite[] = writes.map((write) =>
      write.value === null
        ? { key: write.key, value: null }
        : {
            key: write.key,
            value: write.value,
            expiresAt: write.ttlMs === null ? null : now + write.ttlMs,
          },
    );
    const txnId = changesetCommitKey(id);
    let ticket: number | null = null;
    let outcome: { status: number; error: string | null } = {
      status: 503,
      error: "unavailable",
    };
    try {
      if (
        now >=
        (row.decided_at ?? row.created_at) + CHANGESET_RESEND_LIMIT_MS
      ) {
        this.unconfirmed(
          id,
          writes,
          "the commit's outcome was not learned while its record was sure to be kept; its writes may have been applied or not: read the keys to check",
          requestId,
        );
        return;
      }
      const lapse = await this.lapse(row);
      if (lapse !== null) {
        await this.settleRefused(
          row,
          txnId,
          reads,
          kvWrites,
          requestId,
          new DomainError(
            "forbidden",
            lapse === "oauth_off"
              ? "OAuth is off, and an OAuth grant proposed this change set, so its writes were not applied; nothing was written"
              : `the credential that proposed this change set no longer stands (${lapse}), so its writes were not applied; nothing was written`,
          ),
        );
        return;
      }
      const gate = await this.admit(row, requestId, facts, writes.length);
      if (gate === "suspended") {
        await this.settleRefused(
          row,
          txnId,
          reads,
          kvWrites,
          requestId,
          new DomainError(
            "client_suspended",
            "the client that proposed this change set is suspended, so its writes were not applied; nothing was written",
          ),
        );
        return;
      }
      ticket = gate;
      const committed = await this.commit(
        row,
        txnId,
        reads,
        kvWrites,
        requestId,
      );
      this.applied(id, committed, requestId);
      outcome = { status: 200, error: null };
    } catch (error) {
      if (
        error instanceof DomainError &&
        error.code === "transaction_not_prepared"
      ) {
        // The commit across slots was decided committed, but some part's
        // prepared row and record are gone (its record expired, or a
        // restore lost it): every resend answers the same, and its
        // versions are not known. Ended `applied`, with the failure for
        // an operator to check those keys, instead of tried again
        // without end (review).
        outcome = { status: 500, error: error.code };
        this.unconfirmed(id, writes, error.message, requestId);
        return;
      }
      if (
        error instanceof DomainError &&
        DEFINITE_FAILURES.has(error.code) &&
        // Another transaction held a key while committing: no key
        // changed, so it is not conflicted; tried again below.
        !isContention({ code: error.code, reason: error.message })
      ) {
        outcome = { status: 409, error: error.code };
        await this.conflicted(
          row,
          writes,
          settledOrAs(error, id, requestId),
          requestId,
        );
        return;
      }
      const attempts = row.attempts + 1;
      this.sql.exec(
        `UPDATE changesets SET attempts = ?, due_at = ?
         WHERE id = ? AND state = 'approved'`,
        attempts,
        recoveryDueAt(
          Date.now(),
          attempts,
          APPLY_RECOVERY_DELAY_MS,
          MAX_APPLY_RECOVERY_DELAY_MS,
        ),
        id,
      );
      const attemptCount: number = attempts;
      log("warn", "change set commit left to the recovery alarm", {
        requestId,
        changesetRef: logRef(id),
        attempts: attemptCount,
        ...errorFields(error),
      });
    } finally {
      if (ticket !== null) {
        await this.finishTicket(row.client, ticket, outcome);
      }
    }
  }

  /** Ends the change set as conflicted by a definite refusal. */
  private async conflicted(
    row: ChangesetRow,
    writes: readonly StagedWrite[],
    error: DomainError,
    requestId: string,
  ): Promise<void> {
    const changed =
      error.code === "client_suspended" ? [] : await this.changedSince(writes);
    this.finish(row.id, "conflicted", {
      changed,
      ...(error.code === "transaction_conflict" ||
      error.code === "precondition_failed"
        ? {}
        : { failure: { code: error.code, reason: error.message } }),
    });
    log("info", "change set conflicted", {
      requestId,
      changesetRef: logRef(row.id),
      failure: error.code,
    });
  }

  /**
   * Admits the apply at the proposer's gate (src/budget/gate.ts
   * `gateAdmit`, the exact path's admission): its ticket, "suspended", or
   * null for "default" and "admin", which have no gate.
   * @throws when the gate cannot be reached (the outcome is unknown: the
   *   alarm tries again; nothing is applied meanwhile).
   */
  private async admit(
    row: ChangesetRow,
    requestId: string,
    facts: GateFacts | null,
    keys: number,
  ): Promise<number | "suspended" | null> {
    return admitAtGate(
      this.env,
      row.client,
      facts ?? recoveryFacts(requestId, keys),
    );
  }

  /** Gives the ticket back with the outcome. Never throws. */
  private async finishTicket(
    client: string,
    ticket: number,
    outcome: { status: number; error: string | null },
  ): Promise<void> {
    await finishAtGate(this.env, client, ticket, outcome);
  }

  /**
   * Whether the proposer's credential still stands
   * (`credentialStanding`, the check a saga's steps make too), or why not:
   * lapsed for good, or an OAuth grant's while OAuth is off. Either way
   * the apply is refused (`settleRefused`), never held: an approval is an
   * operator's word when it is given, not for whenever OAuth comes back.
   * A change set staged by an older Worker has none to check.
   * @throws DomainError `unavailable` while its records cannot be read:
   *   the apply is then not run, and is tried again after a backoff, as an
   *   unknown outcome is.
   */
  private async lapse(
    row: ChangesetRow,
  ): Promise<CredentialLapse | "oauth_off"> {
    if (row.credential === undefined || row.credential === null) {
      return null;
    }
    const standing = await credentialStanding(
      this.env,
      row.client,
      row.credential,
      false,
      { kind: "changeset", id: row.id },
    );
    if (standing === "unknown") {
      throw new DomainError(
        "unavailable",
        "the credential that proposed this change set could not be checked; the apply is tried again",
      );
    }
    return standing;
  }

  /**
   * Why an approval is refused before anything is decided, or null: a
   * change set an OAuth grant proposed, while OAuth is off, stays pending
   * for the operator to turn OAuth on or reject it. A lapsed credential is not
   * refused here: its approval ends the change set `conflicted` (`apply`),
   * and neither is one that cannot be checked, which the apply waits for.
   * Only a grant's is looked at, so no other approval reads more.
   */
  async approvalRefusal(id: string): Promise<Failure | null> {
    const row = this.row(id);
    if (
      row?.state !== "pending" ||
      row.expires_at <= Date.now() ||
      typeof row.credential !== "string" ||
      parseRecordedCredential(row.credential).grantId === null
    ) {
      return null;
    }
    const standing = await credentialStanding(
      this.env,
      row.client,
      row.credential,
      false,
      { kind: "changeset", id },
    );
    return standing === "oauth_off"
      ? {
          code: "forbidden",
          reason:
            "OAuth is off, and an OAuth grant proposed this change set: turn OAuth on first to apply its writes, or reject the change set",
        }
      : null;
  }

  /**
   * An approved change set whose proposer is suspended, or whose
   * credential does not stand (`lapse`): nothing is applied
   * that was not decided before. Across slots, a commit still preparing is
   * decided abort and its locks released; one decided commit is finished,
   * since a part of it may be in already (atomicity, I8), and the change
   * set is applied. In one slot, a commit already in (its record, which
   * the shard settles for good: kv.ts settleCommitKey) is applied;
   * otherwise nothing is, ever (the shard refuses the commit from then
   * on), and
   * the change set ends conflicted with the failure `client_suspended`
   * or `forbidden` (terminal: resuming the client, or turning OAuth on,
   * does not bring it back; the agent proposes again). An unknown outcome
   * throws, and the alarm tries again.
   */
  private async settleRefused(
    row: ChangesetRow,
    txnId: string,
    reads: readonly KvRead[],
    writes: readonly KvWrite[],
    requestId: string,
    refusal: DomainError,
  ): Promise<void> {
    const slots = new Set(writes.map((write) => slotOf(write.key)));
    const [first] = writes;
    if (first === undefined) {
      throw new DomainError("invalid_request", "a change set writes nothing");
    }
    let decided = false;
    if (slots.size > 1) {
      const state = await this.settleKv(txnId, {
        code: refusal.code,
        reason: refusal.message,
      });
      decided = state === "committed";
    } else {
      // Whether the one-slot commit is in, settled on its shard for good
      // (kv.ts settleCommitKey): its record, or else a stand-in under its
      // key that refuses the commit should it still arrive (sent before
      // this object was reset, on its way to a shard the suspension has
      // not reached; THREAT-MODEL I64).
      const together = keysOf({ writes, reads });
      try {
        decided = await callOwner(
          this.env,
          [first.key],
          (shard) => shard.settleCommitKey(first.key, txnId, row.fingerprint),
          { together },
        );
      } catch (error) {
        if (!isMissingMethod(error)) {
          throw error;
        }
        // A shard from before it, during a deploy: a dry run, a replay or
        // not, as before, which leaves that window open.
        decided = await this.rehearsedReplay(
          row,
          txnId,
          reads,
          writes,
          together,
        );
      }
    }
    if (decided) {
      // Decided before the suspension: its replay gives the versions.
      const committed = await this.commit(row, txnId, reads, writes, requestId);
      this.applied(row.id, committed, requestId);
      return;
    }
    await this.conflicted(row, [], refusal, requestId);
  }

  /**
   * Whether a one-slot commit is in, by a dry run of it (a replay or
   * not): for a shard from before settleCommitKey. Not a durable record.
   */
  private async rehearsedReplay(
    row: ChangesetRow,
    txnId: string,
    reads: readonly KvRead[],
    writes: readonly KvWrite[],
    together: readonly string[],
  ): Promise<boolean> {
    const [first] = writes;
    if (first === undefined) {
      return false;
    }
    try {
      return (
        await callOwner(
          this.env,
          [first.key],
          (shard) =>
            shard.dryRunCommit({
              reads,
              writes,
              idempotencyKey: txnId,
              fingerprint: row.fingerprint,
              by: row.client,
            }),
          { together },
        )
      ).replayed;
    } catch (error) {
      if (!(
        error instanceof DomainError && DEFINITE_FAILURES.has(error.code)
      )) {
        throw error;
      }
      // A definite refusal of the rehearsal: the commit is not in.
      return false;
    }
  }

  /**
   * The commit, as the change set's client (commitAs): each written key's
   * commit sequence, a deleted key's too, as POST /transactions/commit
   * answers it.
   */
  private async commit(
    row: ChangesetRow,
    txnId: string,
    reads: readonly KvRead[],
    writes: readonly KvWrite[],
    requestId: string,
  ): Promise<Committed> {
    const { versions, incomplete } = await commitAs(
      this.env,
      this.runKv,
      { txnId, fingerprint: row.fingerprint, reads, writes, by: row.client },
      requestId,
    );
    return {
      versions,
      // Some parts' records were gone (kv-commits.ts finish): their keys'
      // versions are null, and the failure says the commit is decided but
      // not confirmed for them.
      ...(incomplete === undefined ? {} : { failure: incomplete }),
    };
  }

  /** The staged keys whose version is no longer the staged one. */
  private async changedSince(
    writes: readonly StagedWrite[],
  ): Promise<NonNullable<ChangesetView["changed"]>> {
    const staged = new Map(writes.map((write) => [write.key, write.version]));
    try {
      const views = await callEachSlotPart(
        this.env,
        writes.map((write) => write.key),
        (shard, keys) => shard.readKeys(keys, null),
      );
      return views
        .flatMap(({ keys, value }) =>
          keys.map((key, index) => ({
            key,
            staged: staged.get(key) ?? null,
            now: value.items[index]?.version ?? null,
          })),
        )
        .filter((entry) => entry.staged !== entry.now);
    } catch {
      // Which keys is a courtesy; the outcome is the conflict either way.
      return [];
    }
  }

  /** The ids due for the alarm, at most `limit`. */
  due(now: number, limit: number): string[] {
    return this.sql
      .exec<{ id: string }>(
        `SELECT id FROM changesets WHERE due_at <= ?
         ORDER BY due_at LIMIT ?`,
        now,
        limit,
      )
      .toArray()
      .map((row) => row.id);
  }

  /** When the alarm must next look at a change set; null for never. */
  nextDue(): number | null {
    return this.sql
      .exec<{ next: number | null }>(
        "SELECT MIN(due_at) AS next FROM changesets",
      )
      .one().next;
  }

  /**
   * The alarm's work on one due change set: expire it, repeat its
   * commit, or delete its record once kept long enough. Never throws.
   */
  async recover(id: string, now: number): Promise<void> {
    const row = this.row(id);
    if (row === null) {
      return;
    }
    if (isTerminal(row.state)) {
      this.sql.exec("DELETE FROM changeset_writes WHERE changeset_id = ?", id);
      this.sql.exec(
        "DELETE FROM changesets WHERE id = ? AND state = ?",
        id,
        row.state,
      );
      return;
    }
    if (row.state === "pending") {
      if (row.expires_at <= now) {
        this.storage.transactionSync(() =>
          this.end(id, "pending", "expired", null),
        );
      } else {
        this.sql.exec(
          "UPDATE changesets SET due_at = expires_at WHERE id = ?",
          id,
        );
      }
      return;
    }
    await this.apply(id, "changeset-recovery");
  }

  /** A pending change set to a terminal state, its values deleted. */
  private end(
    id: string,
    from: ChangesetState,
    to: ChangesetState,
    result: Record<string, unknown> | null,
  ): boolean {
    const now = Date.now();
    const { rowsWritten } = this.sql.exec(
      `UPDATE changesets SET state = ?, decided_at = COALESCE(decided_at, ?),
         result = ?, due_at = ?
       WHERE id = ? AND state = ?`,
      to,
      now,
      result === null ? null : JSON.stringify(result),
      now + CHANGESET_RETENTION_MS,
      id,
      from,
    );
    if (rowsWritten > 0) {
      this.sql.exec("DELETE FROM changeset_writes WHERE changeset_id = ?", id);
    }
    return rowsWritten > 0;
  }

  /**
   * Ends a change set whose commit may be in or not, with no record left
   * that could tell: `applied`, every version null and the failure for an
   * operator to check the keys.
   */
  private unconfirmed(
    id: string,
    writes: readonly StagedWrite[],
    reason: string,
    requestId: string,
  ): void {
    this.applied(
      id,
      {
        versions: Object.fromEntries(writes.map((write) => [write.key, null])),
        failure: { code: "transaction_not_prepared", reason },
      },
      requestId,
    );
  }

  /** Ends a change set applied, and logs it: at warn when unconfirmed. */
  private applied(id: string, committed: Committed, requestId: string): void {
    this.finish(id, "applied", { ...committed });
    if (committed.failure === undefined) {
      log("info", "change set applied", {
        requestId,
        changesetRef: logRef(id),
      });
    } else {
      log("warn", "change set applied without its parts' records", {
        requestId,
        changesetRef: logRef(id),
      });
    }
  }

  private finish(
    id: string,
    to: "applied" | "conflicted",
    result: Record<string, unknown>,
  ): void {
    this.storage.transactionSync(() => this.end(id, "approved", to, result));
  }

  private row(id: string): ChangesetRow | null {
    return (
      this.sql
        .exec<ChangesetRow>("SELECT * FROM changesets WHERE id = ?", id)
        .toArray()[0] ?? null
    );
  }

  private require(id: string): ChangesetView {
    const row = this.row(id);
    if (row === null) {
      throw new Error("a change set just written is not there");
    }
    return viewOf(row);
  }

  private writes(id: string): StagedWrite[] {
    return this.sql
      .exec<WriteRow>(
        `SELECT key, value, ttl_ms, version, since FROM changeset_writes
         WHERE changeset_id = ? ORDER BY idx`,
        id,
      )
      .toArray()
      .map((row) => ({
        key: row.key,
        value: row.value,
        ttlMs: row.ttl_ms,
        version: row.version,
        ...(row.since === null ? {} : { since: row.since }),
      }));
  }

  /** A new id naming this pool object. */
  private newId(): string {
    return newPooledId("cs", this.poolIndex());
  }
}

function viewOf(row: ChangesetRow): ChangesetView {
  const result =
    row.result === null
      ? {}
      : (JSON.parse(row.result) as Pick<
          ChangesetView,
          "versions" | "changed" | "failure"
        >);
  return {
    id: row.id,
    client: row.client,
    state: row.state,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
    diff: JSON.parse(row.diff) as DiffEntry[],
    ...(result.versions === undefined ? {} : { versions: result.versions }),
    ...(result.changed === undefined ? {} : { changed: result.changed }),
    ...(result.failure === undefined ? {} : { failure: result.failure }),
    note: row.note ?? null,
  };
}
