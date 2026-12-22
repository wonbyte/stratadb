/**
 * The first class of the Shard's chain (see shard.ts): its storage, the
 * write path every write takes, the waits of the change feed, and the
 * scheduling of the one alarm. It serves no RPC of its own.
 */

import { DurableObject } from "cloudflare:workers";
import { snapshotInProgress } from "../backup/backup";
import {
  currentLsn,
  markTransactionEnd,
  readBackupState,
  hasUnshipped,
} from "../backup/changelog";
import { hasExportPending, readExportState } from "../backup/export";
import { nextHoldCheck, nextLostLegExpiry } from "../ledger/holds";
import { nextBlobDelete, nextExpirySweep } from "../kv/kv";
import { nextPartCheck } from "../kv/txn";
import { errorFields, log } from "../core/log";
import { runMigrations } from "../core/migrations";
import { findSlot, type SlotRecord } from "../slots/ownership";
import { SHARD_MIGRATIONS } from "./schema";
import {
  loadSuspendedWriters,
  suspendedWrite,
  writerSuspended,
  type SuspendedWriters,
} from "./suspensions";

/**
 * How long change records wait to be shipped to R2, in milliseconds. A
 * short batching window: long enough to put many writes in one object,
 * short enough that little is at risk if the object's storage were lost.
 */
export const LOG_SHIP_DELAY_MS = 1_000;
/**
 * Where a shard keeps its own name, in the object's synchronous key-value
 * storage (not a table: no migration, and no part of the data a digest,
 * a backup or a restore covers).
 */
const SHARD_NAME_KEY = "shard-name";
/** Pause between inquiries about a hold that is still undecided. */
export const IN_DOUBT_RETRY_DELAY_MS = 10_000;

/**
 * What `rehearse` throws to roll its transaction back: one instance per
 * rehearsal, so that no other error can be taken for it.
 */
class Rollback extends Error {}

/**
 * A function that returns synchronously. One that returns a promise is
 * refused at compile time: inside `transactionSync`, the work after its
 * first wait would run after the transaction committed (THREAT-MODEL.md,
 * I8, I10, I17; semguard `no-await-in-transactionSync`).
 */
export type Sync<T> = (() => T) &
  (T extends PromiseLike<unknown> ? never : unknown);

/**
 * The Shard's storage, write path and alarm scheduling, shared by every
 * class of its chain (see shard.ts). Abstract: only `Shard` is served.
 */
export abstract class ShardBase extends DurableObject<Cloudflare.Env> {
  protected readonly sql: SqlStorage;

  /**
   * When the pending alarm is due, if this instance set one. A cache only
   * (see `armShipping`); never relied on for correctness.
   */
  protected alarmAt: number | null = null;
  /**
   * Not before when the trash is tried again after a pass that did not
   * finish (see BLOB_RETRY_MIN_MS, shard.ts). In memory: an eviction only
   * brings the next try forward.
   */
  protected blobRetryAt = 0;
  /** The same for the export stream (see EXPORT_RETRY_MIN_MS, shard.ts). */
  protected exportRetryAt = 0;
  /**
   * Whether the last export run stopped at its budget with records left
   * (shard.ts exportChanges): the alarm then comes back at once. In
   * memory: an eviction only waits the shipping delay once.
   */
  protected exportBehind = false;

  /**
   * The clients whose writes this shard refuses (suspensions.ts): read
   * from `client_suspensions` on first use and after each change, so a
   * write's check costs no statement. Null until read.
   */
  private suspendedWriters: SuspendedWriters | null = null;

  /**
   * Change-feed reads waiting for a write (`kvChanges`). In memory only:
   * see there why losing them is harmless.
   */
  private readonly writeWaiters = new Set<() => void>();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Synchronous, so the schema is current before the first request runs.
    runMigrations(ctx.storage, SHARD_MIGRATIONS);
    // The name, kept for an instance started without it (see shardName).
    if (ctx.id.name !== undefined) this.keepName(ctx.id.name);
  }

  /**
   * Runs a write in one synchronous SQLite transaction and makes sure the
   * alarm will ship the change records it produced. Every write of the
   * Shard goes through here, so no change can be left unshipped for lack
   * of an alarm. `apply` must return synchronously: a promise-returning
   * function does not compile (see {@link Sync}).
   */
  protected write<T>(apply: Sync<T>): T {
    const result = this.ctx.storage.transactionSync(() => {
      const before = currentLsn(this.sql);
      const value = apply();
      markTransactionEnd(this.sql, before);
      return value;
    });
    this.armShipping();
    this.wakeWriteWaiters();
    return result;
  }

  /**
   * A write of a client's ({@link write}), refused with `client_suspended`
   * when this shard holds a standing suspension of `by` (suspensions.ts,
   * THREAT-MODEL.md I63), inside the same transaction: no change of the
   * suspension can come between the check and the write. `replay` says
   * whether an answer only repeats a write applied before (an idempotent
   * replay, a part already committed): that one is answered even while
   * suspended, since it changes nothing, and a coordinator must learn
   * that a part it asks again was applied. Without `replay` the check
   * comes first. Never for a dry run: `rehearse` takes no check, and a
   * suspended client's dry run answers as before (I27).
   */
  protected writeAs<T>(
    by: string | null | undefined,
    apply: Sync<T>,
    replay?: (value: T) => boolean,
  ): T {
    const checked = (): T => {
      if (!writerSuspended(this.writers(), by, Date.now())) {
        return apply();
      }
      if (replay === undefined) {
        throw suspendedWrite();
      }
      let value: T;
      try {
        value = apply();
      } catch {
        // Refused for its own reason: it did nothing, and the client is
        // told it is suspended (the transaction rolls back either way).
        throw suspendedWrite();
      }
      if (!replay(value)) {
        // Thrown inside the transaction: whatever apply wrote rolls back.
        throw suspendedWrite();
      }
      return value;
    };
    return this.write(checked as Sync<T>);
  }

  /** The suspended writers, read once (see `suspendedWriters`). */
  protected writers(): SuspendedWriters {
    if (this.suspendedWriters === null) {
      this.suspendedWriters = loadSuspendedWriters(this.sql);
    }
    return this.suspendedWriters;
  }

  /** After a change of `client_suspensions`: read it again on next use. */
  protected forgetWriters(): void {
    this.suspendedWriters = null;
  }

  /**
   * Runs a write exactly as {@link write} would, in one synchronous SQLite
   * transaction, and then rolls it all back: the answer of a dry run
   * (THREAT-MODEL.md, I27). `apply` is the real write path, so a dry run
   * meets every check the write would (conditions, idempotency records,
   * balances, locks, ownership) and cannot drift from it; nothing it did
   * survives, since the transaction is undone by the exception that ends
   * it (`transactionSync` rolls back when its callback throws): no row, no
   * change-log record (the triggers' rows roll back with it, and the
   * log's AUTOINCREMENT counter too), no idempotency record. Nothing
   * outside SQLite is touched: no shipping alarm, no waiter woken, no R2,
   * no other object. A thrown DomainError (the write's refusal) passes
   * through as it would from `write`.
   */
  protected rehearse<T>(apply: Sync<T>): T {
    // A box, not a variable: TypeScript does not see the callback assign.
    const box: { outcome: { readonly value: T } | null } = { outcome: null };
    const rollback = new Rollback("a rehearsed write is rolled back");
    try {
      this.ctx.storage.transactionSync(() => {
        box.outcome = { value: apply() };
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) {
        throw error;
      }
    }
    const outcome = box.outcome;
    if (outcome === null) {
      throw new Error("a rehearsed write ended without an answer");
    }
    return outcome.value;
  }

  /**
   * Resolves at the next write on this shard, or at `deadline`, whichever
   * comes first. Every write wakes every waiter: each reads its own slot
   * again, one indexed query, and waits on if nothing it wants landed. A
   * write that moved the slot away (a release, a freeze) wakes it too, so
   * it answers stale_map or slot_migrating at once and is routed on.
   */
  protected nextWrite(deadline: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        this.writeWaiters.delete(wake);
        resolve();
      };
      // Note: the cluster simulation (test/sim/world.ts) fires a timer of
      // two seconds or less as soon as no call is at work, so there the
      // deadline can come before a write that would have landed in
      // time; the waiter then answers with nothing new, as at any
      // deadline, and is asked again.
      const timer = setTimeout(wake, Math.max(0, deadline - Date.now()));
      this.writeWaiters.add(wake);
    });
  }

  private wakeWriteWaiters(): void {
    for (const wake of [...this.writeWaiters]) {
      wake();
    }
  }

  /**
   * Ensures an alarm is pending no later than one shipping delay from now.
   *
   * `alarmAt` is an in-memory note of the pending alarm, kept only to avoid
   * a storage write on every request. Losing it on eviction is harmless:
   * the alarm itself is durable, and the next write simply sets it again.
   */
  protected armShipping(): void {
    const now = Date.now();
    const wanted = now + LOG_SHIP_DELAY_MS;
    if (this.alarmAt !== null && this.alarmAt > now && this.alarmAt <= wanted) {
      return;
    }
    this.alarmAt = wanted;
    // A storage write, queued with the transaction that just committed and
    // covered by the same output gate. waitUntil keeps the promise owned.
    this.ctx.waitUntil(
      this.ctx.storage.setAlarm(wanted).catch((error: unknown) => {
        if (this.alarmAt === wanted) {
          this.alarmAt = null;
        }
        log("warn", "arming shipping alarm failed", {
          shard: this.shardName(),
          ...errorFields(error),
        });
      }),
    );
  }

  /** When the trash is next tried: its first due entry, after any wait. */
  private nextBlobTry(): number | null {
    const at = nextBlobDelete(this.sql);
    return at === null ? null : Math.max(at, this.blobRetryAt);
  }

  /**
   * Points the alarm at whichever work is due first: the earliest hold
   * check, or shipping when records are waiting. Leaves it unset when
   * there is nothing to do. The minimum delay keeps a hold that cannot be
   * resolved right now from spinning the alarm.
   */
  protected async scheduleAlarm(): Promise<void> {
    const now = Date.now();
    const holdCheck = nextHoldCheck(this.sql);
    const partCheck = nextPartCheck(this.sql);
    const candidates = [
      ...(holdCheck === null
        ? []
        : [Math.max(holdCheck, now + IN_DOUBT_RETRY_DELAY_MS)]),
      ...(partCheck === null
        ? []
        : [Math.max(partCheck, now + IN_DOUBT_RETRY_DELAY_MS)]),
      ...(hasUnshipped(this.sql) ? [now + LOG_SHIP_DELAY_MS] : []),
      ...(readExportState(this.sql).active && hasExportPending(this.sql)
        ? [
            Math.max(
              this.exportRetryAt,
              this.exportBehind ? now : now + LOG_SHIP_DELAY_MS,
            ),
          ]
        : []),
      ...[
        nextExpirySweep(this.sql),
        this.nextBlobTry(),
        nextLostLegExpiry(this.sql),
      ]
        .filter((at): at is number => at !== null)
        .map((at) => Math.max(at, now + LOG_SHIP_DELAY_MS)),
      // The search index and the change push (feed-rpcs.ts), when on.
      ...[this.feedWakeAt(now)].filter((at): at is number => at !== null),
      // An unfinished snapshot carries on in the next run.
      ...(snapshotInProgress(this.sql) &&
      readBackupState(this.sql).restoredFrom === null
        ? [now + LOG_SHIP_DELAY_MS]
        : []),
    ];
    if (candidates.length === 0) {
      return;
    }
    const wanted = Math.min(...candidates);
    // Never moved later (review: each prepare set it to its own second
    // from now, so a shard prepared on more than once a second never ran
    // its alarm: no shipping, no in-doubt checks, no sweeps). The run
    // itself schedules the next: its own alarm is no longer pending.
    const pending = await this.ctx.storage.getAlarm();
    if (pending !== null && pending <= wanted) {
      this.alarmAt = pending;
      return;
    }
    this.alarmAt = wanted;
    await this.ctx.storage.setAlarm(wanted);
  }

  /**
   * When the feeds (search index, change push) next need the alarm, or
   * null: none, as long as no operator enabled one (feed-rpcs.ts).
   */
  protected feedWakeAt(_now: number): number | null {
    return null;
  }

  /** Stores the shard's name for `shardName`, unless it is there already. */
  protected keepName(name: string): void {
    if (this.ctx.storage.kv.get<string>(SHARD_NAME_KEY) !== name) {
      this.ctx.storage.kv.put(SHARD_NAME_KEY, name);
    }
  }

  /**
   * The shard's name: what its backups in R2 are filed under. `ctx.id.name`
   * is missing from an instance started by an alarm that was set before the
   * platform kept names with alarms (2026-03-15), or by a stub made from
   * the id's string, and such an instance keeps serving the calls that
   * reach it by name. The name it had when it was last started by name
   * stands in: without it, that instance would ship its log under its id,
   * where a restore by name never looks.
   */
  protected shardName(): string {
    return this.knownName() ?? this.ctx.id.toString();
  }

  /** The shard's name if this instance knows it, or null. */
  protected knownName(): string | null {
    return (
      this.ctx.id.name ??
      this.ctx.storage.kv.get<string>(SHARD_NAME_KEY) ??
      null
    );
  }

  protected slotIs(slot: number, state: SlotRecord["state"]): boolean {
    return findSlot(this.sql, slot)?.state === state;
  }
}
