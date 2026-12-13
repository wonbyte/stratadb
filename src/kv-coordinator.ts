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

import { DomainError, type Failure, type Result } from "./errors";
import type { KvRead, KvWrite } from "./kv";
import type { KvPartRef, KvPrepareOutcome } from "./kv-txn";
import { errorFields, log } from "./log";
import type { Migration } from "./migrations";
import { backoffDelayMs, DEFAULT_RETRY_POLICY } from "./retry";
import { callOwner } from "./router";
import { validateId } from "./validation";

/** The part of a transaction in one slot, as the Worker splits it. */
export interface KvTxnPart {
  readonly slot: number;
  readonly reads: readonly KvRead[];
  readonly writes: readonly KvWrite[];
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
}

type KvTxnState =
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

/** Refusals that are a definite "no" vote; anything else is retried. */
const NO_VOTE_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "payload_too_large",
  "idempotency_conflict",
  "transaction_conflict",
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
      return {
        ok: true,
        value: { sequences: begun.sequences ?? {}, replayed: true },
      };
    }
    await this.armAlarm();
    let final: KvTxnRecord;
    try {
      final = await this.drive(request.txnId, begun.attempt);
    } catch (error) {
      log("warn", "transaction left to the recovery alarm", {
        requestId,
        txnId: request.txnId,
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
      return {
        ok: true,
        value: {
          sequences: final.sequences ?? {},
          replayed: final.replayed,
        },
      };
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
   * decision. "unknown" when there is no record (see Shard.resolvePart).
   */
  resolve(ref: KvPartRef): "commit" | "abort" | "pending" | "unknown" {
    const record = this.read(ref.txnId);
    if (record === null) {
      return "unknown";
    }
    if (
      record.attempt !== ref.attempt ||
      !record.parts.some((part) => part.slot === ref.slot) ||
      record.state === "aborting" ||
      record.state === "aborted"
    ) {
      return "abort";
    }
    return record.state === "preparing" ? "pending" : "commit";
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
    this.sql.exec(
      `INSERT OR REPLACE INTO kv_txns
         (txn_id, fingerprint, parts, state, request_id, attempt, due_at)
       VALUES (?, ?, ?, 'preparing', ?, ?, ?)`,
      request.txnId,
      request.fingerprint,
      JSON.stringify(request.parts),
      requestId,
      this.config.nextAttempt(existing?.attempt ?? 0),
      Date.now() + this.config.recoveryDelayMs,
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
        this.sql.exec(
          "DELETE FROM kv_txns WHERE txn_id = ? AND state = ?",
          txnId,
          row.state,
        );
      } else {
        this.setDue(txnId, purgeAt);
      }
      return;
    }
    try {
      await this.drive(txnId);
    } catch (error) {
      const attempts = this.noteFailedRecovery(txnId);
      log("warn", "transaction recovery attempt failed", {
        txnId,
        requestId: row.request_id,
        attempts,
        ...errorFields(error),
      });
      this.setDue(
        txnId,
        Date.now() +
          backoffDelayMs(attempts, {
            ...DEFAULT_RETRY_POLICY,
            baseDelayMs: this.config.recoveryDelayMs,
            maxDelayMs: this.config.maxRecoveryDelayMs,
          }),
      );
    }
  }

  private async drive(txnId: string, attempt?: number): Promise<KvTxnRecord> {
    for (;;) {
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
   * loses the race to a decision other than commit aborts the parts it
   * prepared itself, so their locks do not wait for the in-doubt check.
   */
  private async prepare(record: KvTxnRecord): Promise<void> {
    const votes = await Promise.all(
      record.parts.map((part) => this.vote(record, part)),
    );
    const refusal = votes.find((vote) => !vote.yes);
    if (refusal !== undefined && !refusal.yes) {
      this.decide("aborting", refusal.failure, false, record);
    } else {
      const replayed = votes.every(
        (vote) => vote.yes && vote.outcome === "applied",
      );
      this.decide("committing", null, replayed, record);
    }
    const now = this.require(record.txnId);
    const goingAhead =
      now.attempt === record.attempt &&
      (now.state === "committing" || now.state === "committed");
    if (!goingAhead && now.state !== "preparing") {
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
      const outcome = await callOwner(this.env, [routingKey(part)], (shard) =>
        shard.prepareKvPart(
          {
            ...this.refOf(record, part),
            reads: part.reads,
            writes: part.writes,
            fingerprint: record.fingerprint,
            peers: record.parts.map((each) => each.slot),
          },
          record.requestId,
        ),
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
  ): void {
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
        txnId: record.txnId,
        requestId: record.requestId,
        decision: state,
        failure: failure?.code,
        parts: record.parts.length,
      });
    }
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
              (shard) => shard.commitKvPart(ref, record.requestId),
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
        txnId: record.txnId,
        requestId: record.requestId,
        slots: gone,
      });
    }
    this.sql.exec(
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
    log("info", "transaction finished", {
      txnId: record.txnId,
      requestId: record.requestId,
      state: terminal,
    });
  }

  private noteFailedRecovery(txnId: string): number {
    this.sql.exec(
      `UPDATE kv_txns SET recovery_attempts = recovery_attempts + 1
       WHERE txn_id = ?`,
      txnId,
    );
    const record = this.require(txnId);
    if (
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

  private setDue(txnId: string, dueAt: number): void {
    this.sql.exec(
      "UPDATE kv_txns SET due_at = ? WHERE txn_id = ?",
      dueAt,
      txnId,
    );
  }

  private readRow(txnId: string): Row | null {
    return (
      this.sql
        .exec<Row>(
          `SELECT txn_id, fingerprint, parts, state, failure_code,
                  failure_reason, replayed, sequences, request_id,
                  recovery_attempts, purge_at, attempt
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
      throw new Error(`no transaction ${txnId} is recorded here`);
    }
    return record;
  }
}
