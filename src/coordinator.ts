/**
 * Coordinator: one Durable Object per cross-shard transfer, named by the
 * transfer id. It runs two-phase commit over the two accounts' shards and
 * is the single place where the transfer's outcome is decided.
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
 */

import { DurableObject } from "cloudflare:workers";
import { capture, DomainError, type Failure, type Result } from "./errors";
import type { PrepareOutcome, TransferLeg } from "./holds";
import type {
  TransferOutcome,
  TransferRequest,
  TransferTiming,
} from "./ledger";
import { errorFields, log } from "./log";
import { runMigrations, type Migration } from "./migrations";
import { recordTransfer } from "./observability";
import { backoffDelayMs, DEFAULT_RETRY_POLICY } from "./retry";
import { callOwner } from "./router";
import { validateAmount, validateId } from "./validation";

/** The stages of a transaction. See the module comment. */
export type TxnState =
  "preparing" | "committing" | "committed" | "aborting" | "aborted";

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
 * Prepare failures that are a definite "no" from a participant. Anything
 * else is an infrastructure problem with an unknown outcome and is retried.
 */
const NO_VOTE_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "account_not_found",
  "insufficient_funds",
  "balance_limit_exceeded",
  "idempotency_conflict",
]);

/**
 * The number of a new attempt. Attempts must never repeat for a transfer
 * id, even after the record has been purged and the counter lost: a hold or
 * a late message from an old attempt would otherwise be taken for the new
 * one. So the number is the current time in milliseconds, or one more than
 * the previous attempt if that is larger (a clock that went backwards).
 */
export function nextAttempt(previous: number): number {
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
  };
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
  const { attempt } = record;
  return [
    {
      transferId,
      accountId: fromAccount,
      counterparty: toAccount,
      amount: -amount,
      attempt,
    },
    {
      transferId,
      accountId: toAccount,
      counterparty: fromAccount,
      amount,
      attempt,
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

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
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
  ): Promise<Result<TransferOutcome>> {
    // Date.now() inside a Durable Object only moves on across I/O, which is
    // exactly the granularity wanted here: each phase is I/O.
    const startedAt = Date.now();
    const begun = capture(() =>
      this.ctx.storage.transactionSync(() => this.begin(request, requestId)),
    );
    if (!begun.ok) {
      return begun;
    }
    if (begun.value.state === "committed") {
      return { ok: true, value: { transfer: request, replayed: true } };
    }
    // The recovery path exists before any message is sent. Only storage
    // operations separate this from the record written above, so the two
    // commit together.
    await this.ctx.storage.setAlarm(Date.now() + RECOVERY_DELAY_MS);
    const phases = { prepareMs: 0, finishMs: 0 };
    const beginMs = Date.now() - startedAt;

    let final: TxnRecord;
    try {
      final = await this.drive(begun.value.attempt, phases);
    } catch (error) {
      log("warn", "transfer left to the recovery alarm", {
        requestId,
        transferId: request.transferId,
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
    if (final.state === "committed") {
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
   * "commit" only if that leg belongs to the CURRENT attempt and that
   * attempt has decided to commit. A hold from a superseded attempt, or one
   * that does not match the stored transfer, is told to abort: committing it
   * would apply a transfer nobody decided.
   *
   * "No record" answers abort too: a record is always written before the
   * first prepare is sent, so a missing record means the transaction is
   * over and forgotten. That cannot be a commit the asker missed, because a
   * commit removes both holds before the record is ever deleted.
   */
  resolve(leg: TransferLeg): Decision {
    const record = this.read();
    if (
      record === null ||
      !legsOf(record).some((known) => sameLeg(known, leg)) ||
      record.state === "aborting" ||
      record.state === "aborted"
    ) {
      return "abort";
    }
    return record.state === "preparing" ? "pending" : "commit";
  }

  /** Returns the stored transaction, or null. For operators and tests. */
  status(): TxnRecord | null {
    return this.read();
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
  begin(request: TransferRequest, requestId: string): TxnRecord {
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

    const existing = this.read();
    // An aborted attempt applied nothing, so the id may be used again, even
    // for different parameters, as a NEW attempt. Any other state binds the
    // id to its request.
    if (existing !== null && existing.state !== "aborted") {
      if (!sameTransfer(existing.transfer, request)) {
        throw new DomainError(
          "idempotency_conflict",
          `transfer ${request.transferId} was already used with different parameters`,
        );
      }
      return existing;
    }
    this.sql.exec(
      `INSERT OR REPLACE INTO txn
         (id, transfer_id, from_account, to_account, amount, state, request_id,
          attempt)
       VALUES (1, ?, ?, ?, ?, 'preparing', ?, ?)`,
      request.transferId,
      request.fromAccount,
      request.toAccount,
      request.amount,
      requestId,
      nextAttempt(existing?.attempt ?? 0),
    );
    return this.require();
  }

  /**
   * Performs one phase of the protocol for the stored transaction and
   * returns its state afterwards. The inline run and the alarm call this in
   * a loop; tests call it to stop between phases.
   *
   * @throws when a shard cannot be reached. The phase can be repeated.
   */
  async advance(phases?: {
    prepareMs: number;
    finishMs: number;
  }): Promise<TxnState> {
    const record = this.require();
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
    return this.require().state;
  }

  /**
   * Recovery. Fires when a transaction has not finished inline (the caller
   * went away, this object was evicted, a shard was unreachable) and
   * repeats the outstanding phase. Also deletes the record of a finished
   * transaction once its retention time has passed.
   *
   * Never throws: failures are logged and the alarm is set again with
   * exponential backoff.
   */
  override async alarm(): Promise<void> {
    this.ensureSchema();
    const row = this.readRow();
    if (row === null) {
      return;
    }
    if (isTerminal(row.state)) {
      await this.purgeIfDue(row);
      return;
    }
    try {
      await this.drive();
    } catch (error) {
      const attempts = this.noteFailedRecovery();
      log("warn", "transfer recovery attempt failed", {
        transferId: row.transfer_id,
        requestId: row.request_id,
        attempts,
        ...errorFields(error),
      });
      await this.ctx.storage.setAlarm(
        Date.now() +
          backoffDelayMs(attempts, {
            ...DEFAULT_RETRY_POLICY,
            baseDelayMs: RECOVERY_DELAY_MS,
            maxDelayMs: MAX_RECOVERY_DELAY_MS,
          }),
      );
    }
  }

  // ---------------------------------------------------------------------
  // The protocol
  // ---------------------------------------------------------------------

  /**
   * Advances until the transaction is over; arms the retention alarm.
   *
   * With `attempt`, stops as soon as the stored transaction is no longer
   * that attempt (a newer request reused the aborted id) and returns the
   * newer record, so the caller can tell its own attempt was superseded.
   */
  private async drive(
    attempt?: number,
    phases?: { prepareMs: number; finishMs: number },
  ): Promise<TxnRecord> {
    for (;;) {
      const state = await this.advance(phases);
      const now = this.require();
      if (attempt !== undefined && now.attempt !== attempt) {
        return now;
      }
      if (isTerminal(state)) {
        break;
      }
    }
    await this.ctx.storage.setAlarm(Date.now() + TXN_RETENTION_MS);
    return this.require();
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
   * check. So a losing run that finds this attempt aborting or aborted, or
   * superseded by a newer attempt, aborts the legs it prepared itself. The
   * abort only removes a hold of exactly this leg and attempt.
   */
  private async prepare(record: TxnRecord): Promise<void> {
    const legs = legsOf(record);
    const votes = await Promise.all(
      legs.map((leg) => this.vote(leg, record.requestId)),
    );
    const refusal = votes.find((vote) => !vote.yes);
    if (refusal !== undefined && !refusal.yes) {
      this.decide("aborting", refusal.failure, false, record);
    } else {
      // Both legs already in the ledger: an earlier run (whose record has
      // since been purged) or the single-shard path committed this transfer.
      const alreadyApplied = votes.every(
        (vote) => vote.yes && vote.outcome === "applied",
      );
      this.decide(
        alreadyApplied ? "committed" : "committing",
        null,
        alreadyApplied,
        record,
      );
    }

    const now = this.require();
    const stillThisAttempt = now.attempt === record.attempt;
    const goingAhead =
      stillThisAttempt &&
      (now.state === "committing" || now.state === "committed");
    if (!goingAhead && now.state !== "preparing") {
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
  ): void {
    const { rowsWritten } = this.sql.exec(
      `UPDATE txn SET state = ?, failure_code = ?, failure_reason = ?,
                      replayed = ?, purge_at = ?
       WHERE state = 'preparing' AND attempt = ?`,
      state,
      failure?.code ?? null,
      failure?.reason ?? null,
      replayed ? 1 : 0,
      isTerminal(state) ? Date.now() + TXN_RETENTION_MS : null,
      record.attempt,
    );
    if (rowsWritten > 0) {
      log("info", "transfer decided", {
        transferId: record.transfer.transferId,
        requestId: record.requestId,
        decision: state,
        failure: failure?.code,
      });
    }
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
    await Promise.all(
      legsOf(record).map((leg) =>
        callOwner(this.env, [leg.accountId], (shard) =>
          terminal === "committed"
            ? shard.commitTransfer(leg, record.requestId)
            : shard.abortTransfer(leg, record.requestId),
        ),
      ),
    );
    this.sql.exec(
      "UPDATE txn SET state = ?, purge_at = ? WHERE state = ? AND attempt = ?",
      terminal,
      Date.now() + TXN_RETENTION_MS,
      record.state,
      record.attempt,
    );
    log("info", "transfer finished", {
      transferId,
      requestId: record.requestId,
      state: terminal,
    });
    recordTransfer(
      this.env,
      terminal,
      record.failure?.code ?? "",
      record.recoveryAttempts,
    );
  }

  // ---------------------------------------------------------------------
  // Recovery bookkeeping
  // ---------------------------------------------------------------------

  /**
   * Counts a failed recovery run. A transaction that is still only
   * preparing after too many of them is aborted (by the same
   * compare-and-set as any other decision), which releases the funds held
   * on the shard that could be reached.
   */
  private noteFailedRecovery(): number {
    this.sql.exec("UPDATE txn SET recovery_attempts = recovery_attempts + 1");
    const record = this.require();
    if (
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

  /**
   * Deletes everything once the retention time has passed. If the alarm
   * fired early (it was armed for recovery and the transaction finished
   * just before), it is simply set for the right time.
   */
  private async purgeIfDue(row: TxnRow): Promise<void> {
    const purgeAt = row.purge_at ?? Date.now() + TXN_RETENTION_MS;
    if (Date.now() < purgeAt) {
      await this.ctx.storage.setAlarm(purgeAt);
      return;
    }
    await this.ctx.storage.deleteAlarm();
    // Removes the tables too, so a finished transaction costs no storage.
    // Every entry point calls ensureSchema(), which recreates them if this
    // transfer id is ever used again.
    await this.ctx.storage.deleteAll();
  }

  // ---------------------------------------------------------------------
  // Storage
  // ---------------------------------------------------------------------

  /**
   * Creates the schema if it is missing. Called by every entry point rather
   * than once in the constructor, because purging deletes the tables while
   * the object may stay in memory. It is one cheap query when up to date.
   */
  private ensureSchema(): void {
    runMigrations(this.ctx.storage, COORDINATOR_MIGRATIONS);
  }

  private readRow(): TxnRow | null {
    this.ensureSchema();
    return (
      this.sql
        .exec<TxnRow>(
          `SELECT transfer_id, from_account, to_account, amount, state,
                  failure_code, failure_reason, replayed, request_id,
                  recovery_attempts, purge_at, attempt
           FROM txn`,
        )
        .toArray()[0] ?? null
    );
  }

  private read(): TxnRecord | null {
    const row = this.readRow();
    return row === null ? null : toRecord(row);
  }

  private require(): TxnRecord {
    const record = this.read();
    if (record === null) {
      throw new Error("no transaction is recorded in this coordinator");
    }
    return record;
  }
}
