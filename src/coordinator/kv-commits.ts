/**
 * Coordination of multi-slot key-value transactions: the same two-phase
 * commit as transfers (coordinator.ts), over one part per slot instead of
 * two legs. It runs inside the Coordinator objects of the same pool, with
 * its own table, and follows the same rules:
 *
 *   preparing   ask every slot's shard to validate and lock its part
 *       |  every part said yes       -> committing
 *       |  one said no               -> aborting
 *   committing  tell every part to commit -> committed  (terminal)
 *   aborting    tell every part to abort  -> aborted    (terminal, retryable)
 *
 *  - Persist before acting: the record exists, due for recovery, before
 *    the first prepare; the decision is stored before any part hears it.
 *  - Decide once: every state change is a compare-and-set on the stored
 *    state and attempt.
 *  - Every message is idempotent; the alarm repeats the outstanding phase
 *    until the transaction is over, and gives up a transaction that cannot
 *    even be prepared after MAX_PREPARE_RECOVERY_ATTEMPTS.
 *
 * The lasting record of a committed transaction is each part's commit
 * record (kv_commits) on its shard. This object's record is kept a day
 * and then deleted.
 *
 * Commit records expire one by one, each a day after its part committed,
 * and a record past its expiry counts as absent on every shard whether or
 * not it has been collected yet (kv.ts dropExpiredRecord). This record is
 * stamped for deletion only once every part has committed, and is kept as
 * long as a commit record, so it outlives all of them: a retry either
 * finds it, or finds no part's record and runs the transaction afresh in
 * every slot, never applied in some slots and "already applied" in others.
 * A part whose record expired before the commit reached the other parts
 * (a shard away for more than a day) is neither prepared nor recorded
 * when committed again; finish takes that as done.
 */

import {
  DomainError,
  type ErrorCode,
  type Failure,
  type Result,
} from "../core/errors";
import type { KvRead, KvWrite } from "../kv/kv";
import { splitBySlot, type KvPartRef, type KvPrepareOutcome } from "../kv/txn";
import { errorFields, log, logRef } from "../core/log";
import type { Migration } from "../core/migrations";
import { recoveryDueAt } from "../core/retry";
import { callOwner } from "../cluster/router";
import { slotOf } from "../slots/partition";
import { validateId } from "../core/validation";

/** The part of a transaction in one slot, as the Worker splits it. */
export interface KvTxnPart {
  readonly slot: number;
  readonly reads: readonly KvRead[];
  readonly writes: readonly KvWrite[];
  /**
   * The client that sent the transaction (attribution), handed to the
   * part's prepare. Kept in the stored request's JSON, so recovery hands
   * it on too. Absent from older Workers and records: null.
   */
  readonly by?: string | null;
  /**
   * A summary the Worker keeps with the transaction for its replay (an
   * undo's plan, routes/undo.ts), on the first part only. Kept in the
   * stored request's JSON, never handed to a shard. Absent: none.
   */
  readonly note?: string;
}

/** A multi-slot transaction to run. */
export interface KvTxnRequest {
  /** The client's Idempotency-Key. */
  readonly txnId: string;
  /** A digest of the whole request, to detect a reused id. */
  readonly fingerprint: string;
  readonly parts: readonly KvTxnPart[];
}

/** The outcome of a committed transaction. */
export interface KvTxnOutcome {
  /** Per slot, the commit sequence: the new version of its keys. */
  readonly sequences: Readonly<Record<number, number>>;
  /** True when this was a retry of a committed transaction. */
  readonly replayed: boolean;
  /**
   * Present when the commit was decided but some part had neither a
   * prepared row nor a commit record left (`transaction_not_prepared`):
   * its slot has no sequence here, and whether its writes landed is not
   * confirmed. Absent from older coordinators: none.
   */
  readonly incomplete?: Failure;
}

/** A commit one of the coordinator's engines makes as a client. */
export interface CommitAsRequest {
  readonly txnId: string;
  readonly fingerprint: string;
  readonly reads: readonly KvRead[];
  readonly writes: readonly KvWrite[];
  /** The client it is written as (attribution, its gate on the shards). */
  readonly by: string;
}

/** What {@link commitAs} made: each written key's new version. */
export interface CommittedAs {
  /**
   * Each written key's new version: its slot's commit sequence, a
   * delete's too (as POST /transactions/commit answers it); null for a
   * key whose part's record was gone (`incomplete`): decided, not
   * confirmed.
   */
  readonly versions: Record<string, number | null>;
  /** As {@link KvTxnOutcome.incomplete}: the commit is decided, not confirmed. */
  readonly incomplete?: Failure;
}

/**
 * A commit written as a client by one of the coordinator's engines (a
 * change set's apply, a saga's key-value step): one slot's on its shard
 * (`commitKeys`, the keys kept together across a move), several by this
 * object's multi-slot engine (`runKv`). A refusal is thrown as a
 * DomainError of its code.
 * @throws DomainError the commit's refusal.
 */
export async function commitAs(
  env: Cloudflare.Env,
  runKv: (
    request: KvTxnRequest,
    requestId: string,
  ) => Promise<Result<KvTxnOutcome>>,
  commit: CommitAsRequest,
  requestId: string,
): Promise<CommittedAs> {
  const keys = [
    ...commit.writes.map((write) => write.key),
    ...commit.reads.map((read) => read.key),
  ];
  const [first] = keys;
  if (first === undefined || commit.writes.length === 0) {
    throw new DomainError("invalid_request", "a commit writes nothing");
  }
  const versionsOf = (sequenceOf: (key: string) => number | null) =>
    Object.fromEntries(
      commit.writes.map((write) => [write.key, sequenceOf(write.key)]),
    );
  if (new Set(keys.map((key) => slotOf(key))).size === 1) {
    const outcome = await callOwner(
      env,
      [first],
      (shard) =>
        shard.commitKeys(
          {
            reads: commit.reads,
            writes: commit.writes,
            idempotencyKey: commit.txnId,
            fingerprint: commit.fingerprint,
            by: commit.by,
          },
          requestId,
        ),
      { together: keys },
    );
    return { versions: versionsOf(() => outcome.snapshot) };
  }
  const result = await runKv(
    {
      txnId: commit.txnId,
      fingerprint: commit.fingerprint,
      parts: splitBySlot(commit.reads, commit.writes).map((part) => ({
        ...part,
        by: commit.by,
      })),
    },
    requestId,
  );
  if (!result.ok) {
    throw new DomainError(result.error.code, result.error.reason);
  }
  const { sequences, incomplete } = result.value;
  return {
    versions: versionsOf((key) => sequences[slotOf(key)] ?? null),
    ...(incomplete === undefined ? {} : { incomplete }),
  };
}

export type KvTxnState =
  "preparing" | "committing" | "committed" | "aborting" | "aborted";

interface KvTxnRecord {
  readonly txnId: string;
  readonly fingerprint: string;
  readonly parts: readonly KvTxnPart[];
  readonly state: KvTxnState;
  readonly failure: Failure | null;
  readonly replayed: boolean;
  readonly sequences: Readonly<Record<number, number>> | null;
  readonly requestId: string;
  readonly recoveryAttempts: number;
  readonly attempt: number;
  /**
   * The first attempt this record knew (see TxnRecord.knownSince in
   * coordinator.ts); 0 for a record from before it was kept.
   */
  readonly knownSince: number;
}

type Row = {
  txn_id: string;
  fingerprint: string;
  parts: string;
  state: KvTxnState;
  failure_code: Failure["code"] | null;
  failure_reason: string | null;
  replayed: number;
  sequences: string | null;
  request_id: string;
  recovery_attempts: number;
  purge_at: number | null;
  attempt: number;
  known_since: number | null;
};

/** Schema, as a Coordinator migration. */
export const KV_TXNS_MIGRATION: Migration["statements"] = [
  `CREATE TABLE kv_txns (
     txn_id TEXT PRIMARY KEY,
     fingerprint TEXT NOT NULL,
     parts TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN
       ('preparing', 'committing', 'committed', 'aborting', 'aborted')),
     failure_code TEXT,
     failure_reason TEXT,
     replayed INTEGER NOT NULL DEFAULT 0,
     sequences TEXT,
     request_id TEXT NOT NULL,
     recovery_attempts INTEGER NOT NULL DEFAULT 0,
     purge_at INTEGER,
     attempt INTEGER NOT NULL,
     due_at INTEGER
   )`,
  "CREATE INDEX kv_txns_by_due ON kv_txns (due_at) WHERE due_at IS NOT NULL",
];

/**
 * The first attempt a record knew, and what is left of a committed
 * transaction once its record is purged: its id, attempt, fingerprint and
 * slots, kept for KV_COMMITTED_RETENTION_MS (see resolve).
 */
export const KV_COMMITTED_MIGRATION: Migration["statements"] = [
  "ALTER TABLE kv_txns ADD COLUMN known_since INTEGER",
  `CREATE TABLE kv_committed (
     txn_id TEXT PRIMARY KEY,
     attempt INTEGER NOT NULL,
     fingerprint TEXT NOT NULL,
     slots TEXT NOT NULL,
     forget_at INTEGER NOT NULL
   )`,
  "CREATE INDEX kv_committed_by_forget ON kv_committed (forget_at)",
];

/**
 * kv_committed again, WITHOUT ROWID: one b-tree keyed by the transaction
 * id instead of a rowid table plus an index of its primary key. A row is
 * small (an id, a fingerprint, a few slots); there is one per committed
 * multi-slot transaction of the last KV_COMMITTED_RETENTION_MS on this
 * coordinator. Same name and columns, so older code reads it as before.
 */
export const KV_COMMITTED_WITHOUT_ROWID_MIGRATION: Migration["statements"] = [
  `CREATE TABLE kv_committed_lean (
     txn_id TEXT PRIMARY KEY,
     attempt INTEGER NOT NULL,
     fingerprint TEXT NOT NULL,
     slots TEXT NOT NULL,
     forget_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `INSERT INTO kv_committed_lean (txn_id, attempt, fingerprint, slots, forget_at)
   SELECT txn_id, attempt, fingerprint, slots, forget_at FROM kv_committed`,
  "DROP TABLE kv_committed",
  "ALTER TABLE kv_committed_lean RENAME TO kv_committed",
  "CREATE INDEX kv_committed_by_forget ON kv_committed (forget_at)",
];

/**
 * How long a committed transaction is remembered after its record is
 * purged: as long as a shard's backups are kept (backup.ts
 * BACKUP_RETENTION_MS), so a promoted copy restored to any point it can be
 * restored to still learns that a part it holds committed.
 */
export const KV_COMMITTED_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

/** Expired tombstones one alarm run deletes, at most. */
const FORGET_BATCH = 256;

/** Refusals that are a definite "no" vote; anything else is retried. */
const NO_VOTE_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "invalid_request",
  // A part whose keys a tenant placement's prefix splits (shard-map.ts
  // requireWholeSlotParts): refused by the map, before any shard call.
  "keys_not_colocated",
  "payload_too_large",
  "idempotency_conflict",
  "transaction_conflict",
  // The client the part is attributed to is suspended (src/shard/
  // suspensions.ts): a definite no, so the transaction aborts (I63).
  "client_suspended",
]);

type Vote =
  | { readonly yes: true; readonly outcome: KvPrepareOutcome }
  | { readonly yes: false; readonly failure: Failure };

/** Timings and limits shared with the transfer protocol. */
export interface KvEngineConfig {
  readonly recoveryDelayMs: number;
  readonly maxRecoveryDelayMs: number;
  readonly maxPrepareRecoveryAttempts: number;
  readonly retentionMs: number;
  readonly nextAttempt: (previous: number) => number;
}

function isTerminal(state: KvTxnState): boolean {
  return state === "committed" || state === "aborted";
}

function toRecord(row: Row): KvTxnRecord {
  return {
    txnId: row.txn_id,
    fingerprint: row.fingerprint,
    // Written only by this module, from KvTxnPart[].
    parts: JSON.parse(row.parts) as KvTxnPart[],
    state: row.state,
    failure:
      row.failure_code === null
        ? null
        : { code: row.failure_code, reason: row.failure_reason ?? "" },
    replayed: row.replayed === 1,
    sequences:
      row.sequences === null
        ? null
        : (JSON.parse(row.sequences) as Record<number, number>),
    requestId: row.request_id,
    recoveryAttempts: row.recovery_attempts,
    attempt: row.attempt,
    knownSince: row.known_since ?? 0,
  };
}

/** A key of the part, to route by: every key of a part is in its slot. */
function routingKey(part: KvTxnPart): string {
  const key = part.writes[0]?.key ?? part.reads[0]?.key;
  if (key === undefined) {
    throw new DomainError("invalid_request", "a part has no keys");
  }
  return key;
}

/**
 * The answer for a committed transaction: its sequences, and, when some
 * part had neither a prepared row nor a record left, why those slots have
 * none (`incomplete`); when no part has one, that failure itself.
 */
function committedOutcome(
  record: KvTxnRecord,
  replayed: boolean,
): Result<KvTxnOutcome> {
  const sequences = record.sequences ?? {};
  const unconfirmed = record.failure?.code === "transaction_not_prepared";
  if (unconfirmed && Object.keys(sequences).length === 0) {
    return { ok: false, error: record.failure };
  }
  return {
    ok: true,
    value: {
      sequences,
      replayed,
      ...(unconfirmed && record.failure !== null
        ? { incomplete: record.failure }
        : {}),
    },
  };
}

/**
 * The multi-slot transaction protocol of one Coordinator object. Holds no
 * state of its own besides the table; the object passes in its storage.
 */
export class KvTxnEngine {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly env: Cloudflare.Env,
    private readonly config: KvEngineConfig,
    private readonly armAlarm: () => Promise<void>,
  ) {}

  private get sql(): SqlStorage {
    return this.storage.sql;
  }

  /**
   * Runs the transaction to its outcome. Idempotent: the same request
   * again joins the run in progress or reports the stored outcome.
   * `unavailable` means the outcome is unknown; retry with the same id.
   */
  async run(
    request: KvTxnRequest,
    requestId: string,
  ): Promise<Result<KvTxnOutcome>> {
    let begun: KvTxnRecord;
    try {
      begun = this.storage.transactionSync(() =>
        this.begin(request, requestId),
      );
    } catch (error) {
      if (error instanceof DomainError) {
        return {
          ok: false,
          error: { code: error.code, reason: error.message },
        };
      }
      throw error;
    }
    if (begun.state === "committed") {
      return committedOutcome(begun, true);
    }
    await this.armAlarm();
    let final: KvTxnRecord;
    try {
      final = await this.drive(request.txnId, begun.attempt);
    } catch (error) {
      log("warn", "transaction left to the recovery alarm", {
        requestId,
        txnRef: logRef(request.txnId),
        ...errorFields(error),
      });
      return {
        ok: false,
        error: {
          code: "unavailable",
          reason:
            "the transaction is still being processed and its outcome is unknown; retry with the same idempotency key",
        },
      };
    }
    if (final.attempt !== begun.attempt) {
      return {
        ok: false,
        error: {
          code: "transfer_in_progress",
          reason:
            "this attempt was aborted and the idempotency key has been used again; retry with it to see the current attempt",
        },
      };
    }
    if (final.state === "committed") {
      return committedOutcome(final, final.replayed);
    }
    return {
      ok: false,
      error: final.failure ?? {
        code: "internal",
        reason: "the transaction was aborted without a recorded reason",
      },
    };
  }

  /**
   * Answers a shard that holds a prepared part and has not heard the
   * decision. Read-only.
   *
   * A part of the current attempt takes its decision. A part of an earlier
   * attempt of the same transaction (same fingerprint, a slot of it) takes
   * the current attempt's decision too unless that aborted: a shard that
   * was never rewound holds one only until the current attempt's prepare
   * replaces it, so it is a promoted copy restored to before that, and the
   * part has the same writes. Committing it applies what the current
   * attempt would have; aborting it would leave the transaction applied in
   * the other slots only.
   *
   * No record, or a part of an attempt from before this record (its
   * record purged): a committed transaction is remembered for a month
   * after its purge (kv_committed), and a part of it is told to commit.
   * Otherwise "unknown" without a record (see Shard.resolvePart), and
   * abort with one.
   */
  resolve(ref: KvPartRef): "commit" | "abort" | "pending" | "unknown" {
    const record = this.read(ref.txnId);
    if (record !== null) {
      const inParts = record.parts.some((part) => part.slot === ref.slot);
      const aborted = record.state === "aborting" || record.state === "aborted";
      const going = record.state === "preparing" ? "pending" : "commit";
      if (record.attempt === ref.attempt) {
        return !inParts || aborted ? "abort" : going;
      }
      if (ref.attempt > record.attempt) {
        return "abort";
      }
      if (
        inParts &&
        !aborted &&
        ref.fingerprint !== undefined &&
        ref.fingerprint === record.fingerprint
      ) {
        return going;
      }
      if (ref.attempt >= record.knownSince) {
        return "abort";
      }
    }
    const committed = this.readCommitted(ref.txnId);
    if (
      committed !== null &&
      committed.slots.includes(ref.slot) &&
      (committed.attempt === ref.attempt ||
        (ref.attempt < committed.attempt &&
          ref.fingerprint !== undefined &&
          ref.fingerprint === committed.fingerprint))
    ) {
      return "commit";
    }
    return record === null ? "unknown" : "abort";
  }

  /**
   * Ends a transaction without committing anything not decided already:
   * one still preparing (no decision taken) is decided abort, by the same
   * compare-and-set as a refusal, and its parts are told; one decided
   * commit is driven to its end as decided, since a part may have
   * committed and the others must follow (atomicity, I8). For a change set
   * whose proposer was suspended (changesets.ts). Returns the final state,
   * or null when there is no record.
   * @throws when a shard cannot be reached: the outcome is then unknown,
   *   and the call can be repeated.
   */
  async settleUndecided(
    txnId: string,
    failure: Failure,
  ): Promise<KvTxnState | null> {
    const record = this.read(txnId);
    if (record === null) {
      return null;
    }
    if (record.state === "preparing") {
      this.storage.transactionSync(() =>
        this.decide("aborting", failure, false, record),
      );
    }
    return (await this.drive(txnId)).state;
  }

  /**
   * A committed transaction's sequences and the note it was run with,
   * when `fingerprint` is its own and every part's sequence is known;
   * otherwise null (not committed, forgotten, another request under the
   * id, or a part whose record was gone at commit). Read-only.
   */
  committedNote(
    txnId: string,
    fingerprint: string,
  ): {
    readonly sequences: Readonly<Record<number, number>>;
    readonly note: string | null;
  } | null {
    const record = this.read(txnId);
    if (
      record === null ||
      record.state !== "committed" ||
      record.fingerprint !== fingerprint ||
      record.failure !== null ||
      record.sequences === null ||
      record.parts.some((part) => record.sequences?.[part.slot] === undefined)
    ) {
      return null;
    }
    return {
      sequences: record.sequences,
      note: record.parts[0]?.note ?? null,
    };
  }

  /** The stored state of a transaction, or null. For operators and tests. */
  status(txnId: string): { state: KvTxnState; attempt: number } | null {
    const record = this.read(txnId);
    return record === null
      ? null
      : { state: record.state, attempt: record.attempt };
  }

  /**
   * Records the intent, or checks the request against the stored one.
   * Public so tests can stop right after it, as a crash would.
   */
  begin(request: KvTxnRequest, requestId: string): KvTxnRecord {
    validateId(request.txnId, "Idempotency-Key");
    if (request.parts.length < 2) {
      throw new DomainError(
        "invalid_request",
        "a multi-slot transaction has at least two parts",
      );
    }
    const existing = this.read(request.txnId);
    if (existing !== null && existing.state !== "aborted") {
      if (existing.fingerprint !== request.fingerprint) {
        throw new DomainError(
          "idempotency_conflict",
          `idempotency key ${request.txnId} was already used for a different transaction`,
        );
      }
      return existing;
    }
    const attempt = this.config.nextAttempt(existing?.attempt ?? 0);
    this.sql.exec(
      `INSERT OR REPLACE INTO kv_txns
         (txn_id, fingerprint, parts, state, request_id, attempt, due_at,
          known_since)
       VALUES (?, ?, ?, 'preparing', ?, ?, ?, ?)`,
      request.txnId,
      request.fingerprint,
      JSON.stringify(request.parts),
      requestId,
      attempt,
      Date.now() + this.config.recoveryDelayMs,
      existing === null ? attempt : existing.knownSince,
    );
    return this.require(request.txnId);
  }

  /** Performs one phase; returns the state afterwards. Repeatable. */
  async advance(txnId: string): Promise<KvTxnState> {
    const record = this.require(txnId);
    switch (record.state) {
      case "preparing":
        await this.prepare(record);
        break;
      case "committing":
        await this.finish(record, "committed");
        break;
      case "aborting":
        await this.finish(record, "aborted");
        break;
      case "committed":
      case "aborted":
        break;
    }
    return this.require(txnId).state;
  }

  /** Transactions the alarm must look at now. */
  due(now: number, limit: number): string[] {
    return this.sql
      .exec<{ txn_id: string }>(
        "SELECT txn_id FROM kv_txns WHERE due_at <= ? ORDER BY due_at LIMIT ?",
        now,
        limit,
      )
      .toArray()
      .map((row) => row.txn_id);
  }

  /** The earliest due time, or null. */
  nextDue(): number | null {
    return this.sql
      .exec<{ next: number | null }>("SELECT MIN(due_at) AS next FROM kv_txns")
      .one().next;
  }

  /** The alarm's work on one due transaction. Never throws. */
  async recover(txnId: string, now: number): Promise<void> {
    const row = this.readRow(txnId);
    if (row === null) {
      return;
    }
    if (isTerminal(row.state)) {
      const purgeAt = row.purge_at ?? now + this.config.retentionMs;
      if (purgeAt <= now) {
        this.storage.transactionSync(() => {
          if (row.state === "committed") {
            const parts = toRecord(row).parts;
            this.sql.exec(
              `INSERT OR REPLACE INTO kv_committed
                 (txn_id, attempt, fingerprint, slots, forget_at)
               VALUES (?, ?, ?, ?, ?)`,
              txnId,
              row.attempt,
              row.fingerprint,
              JSON.stringify(parts.map((part) => part.slot)),
              now + KV_COMMITTED_RETENTION_MS,
            );
          }
          this.sql.exec(
            "DELETE FROM kv_txns WHERE txn_id = ? AND state = ? AND attempt = ?",
            txnId,
            row.state,
            row.attempt,
          );
        });
      } else {
        this.sql.exec(
          "UPDATE kv_txns SET due_at = ? WHERE txn_id = ? AND state = ? AND attempt = ?",
          purgeAt,
          txnId,
          row.state,
          row.attempt,
        );
      }
      return;
    }
    try {
      await this.drive(txnId, row.attempt);
    } catch (error) {
      const attempts = this.noteFailedRecovery(txnId, row.attempt);
      if (attempts === null) {
        return;
      }
      const requestId: string = row.request_id;
      const attemptCount: number = attempts;
      log("warn", "transaction recovery attempt failed", {
        txnRef: logRef(txnId),
        requestId,
        attempts: attemptCount,
        ...errorFields(error),
      });
      this.setDue(
        txnId,
        row.attempt,
        recoveryDueAt(
          Date.now(),
          attempts,
          this.config.recoveryDelayMs,
          this.config.maxRecoveryDelayMs,
        ),
      );
    }
  }

  private async drive(txnId: string, attempt?: number): Promise<KvTxnRecord> {
    for (;;) {
      const current = this.require(txnId);
      if (attempt !== undefined && current.attempt !== attempt) {
        return current;
      }
      // semguard: -typescript/no-await-in-loop -- multi-slot commit steps run in order: each advance reads the state the previous one stored
      const state = await this.advance(txnId);
      const now = this.require(txnId);
      if (attempt !== undefined && now.attempt !== attempt) {
        return now;
      }
      if (isTerminal(state)) {
        break;
      }
    }
    this.sql.exec(
      `UPDATE kv_txns SET due_at = COALESCE(purge_at, ?)
       WHERE txn_id = ? AND state IN ('committed', 'aborted')`,
      Date.now() + this.config.retentionMs,
      txnId,
    );
    return this.require(txnId);
  }

  private refOf(record: KvTxnRecord, part: KvTxnPart): KvPartRef {
    return { txnId: record.txnId, attempt: record.attempt, slot: part.slot };
  }

  /**
   * Phase one: every vote, then the decision by compare-and-set. A run that
   * loses the race and finds its own attempt aborting or aborted aborts the
   * parts it prepared itself, so their locks do not wait for the in-doubt
   * check. The abort only touches a part of exactly this attempt.
   *
   * A run that finds its attempt superseded by a newer one aborts nothing:
   * the record no longer says how this attempt ended. It may have
   * committed (the newer attempt being the transaction sent again after
   * the record was purged), and a late abort of it reaching a promoted copy
   * restored to when it held this attempt's part would leave the writes in
   * the other slots only. A part it left is adopted by the newer attempt's
   * prepare or settled by the in-doubt check.
   */
  private async prepare(record: KvTxnRecord): Promise<void> {
    const votes = await Promise.all(
      record.parts.map((part) => this.vote(record, part)),
    );
    const refusal = votes.find((vote) => !vote.yes);
    const appliedSomewhere = votes.some(
      (vote) => vote.yes && vote.outcome === "applied",
    );
    let wonAbort = false;
    if (refusal !== undefined && !refusal.yes && !appliedSomewhere) {
      wonAbort = this.decide("aborting", refusal.failure, false, record);
    } else if (refusal !== undefined && !refusal.yes) {
      // At least one part is already committed in its slot (an earlier
      // attempt whose coordinator record was purged). Aborting cannot undo
      // it; committing records any missing part in finish().
      log("warn", "transaction refused on one part but applied on another", {
        txnRef: logRef(record.txnId),
        requestId: record.requestId,
        failure: refusal.failure.code,
      });
      this.decide("committing", null, false, record);
    } else {
      const replayed = votes.every(
        (vote) => vote.yes && vote.outcome === "applied",
      );
      this.decide("committing", null, replayed, record);
    }
    const now = this.require(record.txnId);
    const abortingThisAttempt =
      now.attempt === record.attempt &&
      (now.state === "aborted" || (now.state === "aborting" && !wonAbort));
    if (abortingThisAttempt) {
      await Promise.all(
        record.parts
          .filter((_, index) => votes[index]?.yes === true)
          .map((part) =>
            callOwner(this.env, [routingKey(part)], (shard) =>
              shard.abortKvPart(this.refOf(record, part), record.requestId),
            ),
          ),
      );
    }
  }

  private async vote(record: KvTxnRecord, part: KvTxnPart): Promise<Vote> {
    try {
      const outcome = await callOwner(
        this.env,
        [routingKey(part)],
        (shard) =>
          shard.prepareKvPart(
            {
              ...this.refOf(record, part),
              reads: part.reads,
              writes: part.writes,
              fingerprint: record.fingerprint,
              peers: record.parts.map((each) => each.slot),
              by: part.by ?? null,
            },
            record.requestId,
          ),
        {
          together: [
            ...part.writes.map((write) => write.key),
            ...part.reads.map((read) => read.key),
          ],
        },
      );
      return { yes: true, outcome };
    } catch (error) {
      if (error instanceof DomainError && NO_VOTE_CODES.has(error.code)) {
        return {
          yes: false,
          failure: { code: error.code, reason: error.message },
        };
      }
      throw error;
    }
  }

  private decide(
    state: KvTxnState,
    failure: Failure | null,
    replayed: boolean,
    record: KvTxnRecord,
  ): boolean {
    const { rowsWritten } = this.sql.exec(
      `UPDATE kv_txns SET state = ?, failure_code = ?, failure_reason = ?,
                          replayed = ?
       WHERE txn_id = ? AND state = 'preparing' AND attempt = ?`,
      state,
      failure?.code ?? null,
      failure?.reason ?? null,
      replayed ? 1 : 0,
      record.txnId,
      record.attempt,
    );
    if (rowsWritten > 0) {
      log("info", "transaction decided", {
        txnRef: logRef(record.txnId),
        requestId: record.requestId,
        decision: state,
        failure: failure?.code,
        parts: record.parts.length,
      });
    }
    return rowsWritten > 0;
  }

  /** Phase two: deliver the decision to every part, then finish. */
  private async finish(
    record: KvTxnRecord,
    terminal: "committed" | "aborted",
  ): Promise<void> {
    const sequences: Record<number, number> = {};
    const gone: number[] = [];
    await Promise.all(
      record.parts.map(async (part) => {
        const ref = this.refOf(record, part);
        if (terminal === "committed") {
          try {
            sequences[part.slot] = await callOwner(
              this.env,
              [routingKey(part)],
              (shard) =>
                shard.commitKvPart(
                  { ...ref, fingerprint: record.fingerprint },
                  record.requestId,
                ),
            );
          } catch (error) {
            // Every part voted yes, so a part that is neither prepared nor
            // recorded was committed already and its commit record has
            // expired since (a shard of another part was away longer than
            // the record is kept), or a restored copy put into service in
            // place of its shard was restored to before its prepare. In
            // neither case can repeating the commit change anything; its
            // sequence is unknown.
            if (
              error instanceof DomainError &&
              error.code === "transaction_not_prepared"
            ) {
              gone.push(part.slot);
              return;
            }
            throw error;
          }
        } else {
          await callOwner(this.env, [routingKey(part)], (shard) =>
            shard.abortKvPart(ref, record.requestId),
          );
        }
      }),
    );
    const failure: Failure | null =
      gone.length === 0
        ? record.failure
        : {
            code: "transaction_not_prepared",
            reason: `committed; the part in slot ${gone.join(", ")} had no prepared part and no commit record left (committed earlier with its record expired since, or lost to a restore)`,
          };
    if (gone.length > 0) {
      log("warn", "transaction finished without parts to commit", {
        txnRef: logRef(record.txnId),
        requestId: record.requestId,
        slots: gone,
      });
    }
    const { rowsWritten } = this.sql.exec(
      `UPDATE kv_txns SET state = ?, sequences = ?, purge_at = ?,
                          failure_code = ?, failure_reason = ?
       WHERE txn_id = ? AND state = ? AND attempt = ?`,
      terminal,
      terminal === "committed" ? JSON.stringify(sequences) : null,
      Date.now() + this.config.retentionMs,
      failure?.code ?? null,
      failure?.reason ?? null,
      record.txnId,
      record.state,
      record.attempt,
    );
    if (rowsWritten > 0) {
      log("info", "transaction finished", {
        txnRef: logRef(record.txnId),
        requestId: record.requestId,
        state: terminal,
      });
    }
  }

  private noteFailedRecovery(txnId: string, attempt: number): number | null {
    const { rowsWritten } = this.sql.exec(
      `UPDATE kv_txns SET recovery_attempts = recovery_attempts + 1
       WHERE txn_id = ? AND attempt = ? AND state NOT IN ('committed', 'aborted')`,
      txnId,
      attempt,
    );
    if (rowsWritten === 0) {
      return null;
    }
    const record = this.require(txnId);
    if (
      record.attempt === attempt &&
      record.state === "preparing" &&
      record.recoveryAttempts >= this.config.maxPrepareRecoveryAttempts
    ) {
      this.decide(
        "aborting",
        {
          code: "unavailable",
          reason: "a shard could not be reached; the transaction was aborted",
        },
        false,
        record,
      );
    }
    return record.recoveryAttempts;
  }

  /**
   * When the next tombstone (kv_committed) is to be forgotten, or null.
   * The alarm is set for it too, so that a coordinator with no
   * transaction left still forgets them.
   */
  nextForget(): number | null {
    return this.sql
      .exec<{
        next: number | null;
      }>("SELECT MIN(forget_at) AS next FROM kv_committed")
      .one().next;
  }

  /** Deletes tombstones past their time (kv_committed), a batch at most. */
  forgetCommitted(now: number): void {
    this.sql.exec(
      `DELETE FROM kv_committed WHERE txn_id IN
         (SELECT txn_id FROM kv_committed WHERE forget_at <= ? LIMIT ?)`,
      now,
      FORGET_BATCH,
    );
  }

  private readCommitted(
    txnId: string,
  ): { attempt: number; fingerprint: string; slots: number[] } | null {
    const row = this.sql
      .exec<{ attempt: number; fingerprint: string; slots: string }>(
        "SELECT attempt, fingerprint, slots FROM kv_committed WHERE txn_id = ?",
        txnId,
      )
      .toArray()[0];
    if (row === undefined) {
      return null;
    }
    const parsed: unknown = JSON.parse(row.slots);
    const slots = Array.isArray(parsed)
      ? parsed.filter((slot): slot is number => typeof slot === "number")
      : [];
    return { attempt: row.attempt, fingerprint: row.fingerprint, slots };
  }

  private setDue(txnId: string, attempt: number, dueAt: number): void {
    this.sql.exec(
      `UPDATE kv_txns SET due_at = ?
       WHERE txn_id = ? AND attempt = ? AND state NOT IN ('committed', 'aborted')`,
      dueAt,
      txnId,
      attempt,
    );
  }

  private readRow(txnId: string): Row | null {
    return (
      this.sql
        .exec<Row>(
          `SELECT txn_id, fingerprint, parts, state, failure_code,
                  failure_reason, replayed, sequences, request_id,
                  recovery_attempts, purge_at, attempt, known_since
           FROM kv_txns WHERE txn_id = ?`,
          txnId,
        )
        .toArray()[0] ?? null
    );
  }

  private read(txnId: string): KvTxnRecord | null {
    const row = this.readRow(txnId);
    return row === null ? null : toRecord(row);
  }

  private require(txnId: string): KvTxnRecord {
    const record = this.read(txnId);
    if (record === null) {
      throw new Error(
        `no transaction ${logRef(txnId)} (logRef) is recorded here`,
      );
    }
    return record;
  }
}
