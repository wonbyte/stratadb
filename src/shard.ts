/**
 * Shard: one Durable Object holding a set of slots in its own SQLite
 * database.
 *
 * Why a Durable Object: there is exactly one live instance per shard name,
 * it is single-threaded, and its storage is local and transactional. That
 * gives each shard serializable transactions without any locking code.
 *
 * Rules every method here follows
 *  - RPC methods are synchronous. With no `await`, the input gate keeps
 *    other requests out for the whole method, so a read and the write that
 *    depends on it are atomic. The output gate then holds the reply until
 *    the writes are durable, so a caller never sees a result that could
 *    still be lost.
 *  - Every data method first checks, in that same synchronous block, that
 *    this shard owns the slot of the key (see slots.ts). The caller's shard
 *    map is never trusted.
 *  - Domain failures are RETURNED as a `Result`, never thrown across RPC
 *    (see errors.ts). Anything that throws is a bug or an infrastructure
 *    fault.
 *  - No state lives in instance fields. Fields vanish on eviction; SQLite
 *    does not.
 */

import { DurableObject } from "cloudflare:workers";
import type { Coordinator, Decision } from "./coordinator";
import {
  restoreFromBackup,
  shipLog,
  writeSnapshot,
  type RestoreReport,
  type RestoreTarget,
  type SnapshotManifest,
} from "./backup";
import {
  CHANGELOG_MIGRATION_STATEMENTS,
  currentLsn,
  digestTables,
  readBackupState,
  unshippedCount,
  type BackupState,
  type TableDigest,
} from "./changelog";
import { capture, DomainError, type Result } from "./errors";
import {
  abortLeg,
  commitLeg,
  deferHold,
  dueHolds,
  HOLDS_MIGRATION_STATEMENTS,
  nextHoldCheck,
  prepareLeg,
  type Hold,
  type PrepareOutcome,
  type TransferLeg,
} from "./holds";
import {
  applyTransfer,
  auditLedger,
  createAccount,
  getAccount,
  LEDGER_MIGRATION_STATEMENTS,
  listEntries,
  listEntryLegs,
  type Account,
  type AccountKind,
  type CreateAccountOutcome,
  type EntryLegPage,
  type EntryPage,
  type LedgerAudit,
  type TransferOutcome,
  type TransferRequest,
} from "./ledger";
import {
  commitKeys,
  KV_MIGRATION_STATEMENTS,
  readKeys,
  type KvCommit,
  type KvCommitOutcome,
  type KvItem,
  type KvRead,
  type KvSnapshot,
} from "./kv";
import { errorFields, log } from "./log";
import { runMigrations, type Migration } from "./migrations";
import type { LatestRead } from "./read-cache";
import { hash32, slotOf } from "./partition";
import { withRetry } from "./retry";
import {
  exportSlotPage,
  importSlotPage,
  purgeSlot,
  type SlotCursor,
  type SlotPage,
} from "./slot-data";
import {
  activateSlot,
  assignSlots,
  beginExport,
  beginImport,
  findSlot,
  listSlots,
  releaseSlot,
  requireOwned,
  requireState,
  SLOTS_MIGRATION_STATEMENTS,
  type SlotRecord,
} from "./slots";

/**
 * The shard's schema history. Append only; never edit a shipped entry.
 */
export const SHARD_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "slot ownership table",
    statements: SLOTS_MIGRATION_STATEMENTS,
  },
  {
    version: 2,
    name: "versioned key-value tables",
    statements: KV_MIGRATION_STATEMENTS,
  },
  {
    version: 3,
    name: "ledger tables",
    statements: LEDGER_MIGRATION_STATEMENTS,
  },
  {
    version: 4,
    name: "two-phase commit holds",
    statements: HOLDS_MIGRATION_STATEMENTS,
  },
  {
    version: 5,
    name: "change log, triggers and backup state",
    statements: CHANGELOG_MIGRATION_STATEMENTS,
  },
];

/**
 * How long change records wait to be shipped to R2, in milliseconds. A
 * short batching window: long enough to put many writes in one object,
 * short enough that little is at risk if the object's storage were lost.
 */
export const LOG_SHIP_DELAY_MS = 1_000;
/** Log segments one alarm run uploads before yielding to a fresh run. */
const SHIP_SEGMENTS_PER_ALARM = 8;
/**
 * A snapshot is taken once this many changes have been logged since the
 * last one, which bounds how much log a restore has to replay.
 */
export const SNAPSHOT_EVERY_RECORDS = 50_000;

/** How far logging, shipping and snapshots have got on one shard. */
export interface BackupStatus extends BackupState {
  readonly shard: string;
  /** The LSN of the newest change. */
  readonly currentLsn: number;
  /** Change records not yet in R2. */
  readonly pendingRecords: number;
}

/**
 * How long a prepared leg waits for the coordinator's decision before this
 * shard starts asking for it, in milliseconds. Comfortably longer than a
 * healthy transaction takes, so the inquiry only runs when something broke.
 */
export const IN_DOUBT_TIMEOUT_MS = 30_000;
/** Pause between inquiries about a hold that is still undecided. */
const IN_DOUBT_RETRY_DELAY_MS = 10_000;
/** Holds looked into per alarm run, to bound the work of one run. */
const IN_DOUBT_BATCH_SIZE = 50;

/** Whether a put created a new key or replaced an existing one. */
export type PutOutcome = "created" | "updated";

/** The result of a single-key put. */
export interface PutResult {
  readonly outcome: PutOutcome;
  /** The key's new version. */
  readonly version: number;
  /** True when this was a retry of a write that had already been applied. */
  readonly replayed: boolean;
}

/** The result of a single-key delete. */
export interface DeleteResult {
  /** Whether the key existed. */
  readonly existed: boolean;
  /** The slot sequence of the delete. */
  readonly snapshot: number;
  /** True when this was a retry of a delete that had already been applied. */
  readonly replayed: boolean;
}

/**
 * When a single-key write may proceed:
 *  - "any": always;
 *  - "absent": only if the key does not exist (create, never overwrite);
 *  - "version": only if the key is still at that version (no lost update).
 */
export type WriteCondition =
  | { readonly kind: "any" }
  | { readonly kind: "absent" }
  | { readonly kind: "version"; readonly version: number };

/** A SQLite-backed shard. See the module comment for its concurrency rules. */
export class Shard extends DurableObject<Cloudflare.Env> {
  private readonly sql: SqlStorage;

  /**
   * When the pending alarm is due, if this instance set one. A cache only
   * (see `armShipping`); never relied on for correctness.
   */
  private alarmAt: number | null = null;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Synchronous, so the schema is current before the first request runs.
    runMigrations(ctx.storage, SHARD_MIGRATIONS);
  }

  // ---------------------------------------------------------------------
  // Key-value
  // ---------------------------------------------------------------------

  /**
   * Reads one key, now or at a snapshot of its slot. An absent key is
   * reported with a null value and version.
   */
  getValue(key: string, snapshot: number | null): Result<KvItem> {
    return capture(() => {
      const [item] = readKeys(this.sql, [key], snapshot).items;
      // readKeys returns exactly one item per requested key.
      return item as KvItem;
    });
  }

  /**
   * Reads the latest value of one key for the Worker's cached read path.
   *
   * `knownVersion` is the version the Worker already holds a cached value
   * for. If the key is still at that version the value is not sent again
   * (`unchanged: true`): the round trip confirms freshness without moving
   * the data. This is the same idea as an HTTP conditional GET.
   */
  readLatest(key: string, knownVersion: number | null): Result<LatestRead> {
    return capture(() => {
      const view = readKeys(this.sql, [key], null);
      // readKeys returns exactly one item per requested key.
      const item = view.items[0] as KvItem;
      const unchanged = item.version !== null && item.version === knownVersion;
      return {
        item: unchanged ? { ...item, value: null } : item,
        snapshot: view.snapshot,
        unchanged,
      };
    });
  }

  /**
   * Writes one key if `condition` holds, at most once per idempotency key.
   *
   * Why even a plain put needs a key: a call whose reply is lost is sent
   * again, and so can arrive twice. A conditional put would then fail its
   * own condition; an unconditional one would be applied twice, and if
   * another client wrote in between, the second application would silently
   * undo that write. With the key, the second arrival finds the stored
   * result of the first and changes nothing.
   */
  putValue(
    key: string,
    value: string,
    condition: WriteCondition,
    idempotencyKey: string,
  ): Result<PutResult> {
    return capture(() =>
      // The read of the current version and the write are in one
      // synchronous transaction, so no other request can slip in between.
      this.write(() => {
        const existed = this.currentVersion(key) !== null;
        const { snapshot, replayed } = this.commitOne(
          key,
          value,
          condition,
          idempotencyKey,
        );
        return {
          outcome: existed ? "updated" : "created",
          version: snapshot,
          replayed,
        };
      }),
    );
  }

  /**
   * Deletes one key if `condition` holds, at most once per idempotency key
   * (see {@link putValue}). Deleting a missing key succeeds.
   */
  deleteValue(
    key: string,
    condition: WriteCondition,
    idempotencyKey: string,
  ): Result<DeleteResult> {
    return capture(() =>
      this.write(() => {
        const existed = this.currentVersion(key) !== null;
        const { snapshot, replayed } = this.commitOne(
          key,
          null,
          condition,
          idempotencyKey,
        );
        return { existed, snapshot, replayed };
      }),
    );
  }

  /** Reads several keys of one slot at one snapshot. See {@link readKeys}. */
  readKeys(
    keys: readonly string[],
    snapshot: number | null,
  ): Result<KvSnapshot> {
    return capture(() => readKeys(this.sql, keys, snapshot));
  }

  /**
   * Commits a multi-key transaction against one slot, refusing it if any
   * key it read has changed. See {@link commitKeys}.
   */
  commitKeys(commit: KvCommit, requestId: string): Result<KvCommitOutcome> {
    const result = capture(() =>
      this.write(() =>
        commitKeys(this.sql, commit, "transaction_conflict", Date.now()),
      ),
    );
    log("info", "kv commit", {
      requestId,
      transactionId: commit.idempotencyKey,
      shard: this.ctx.id.name,
      outcome: !result.ok
        ? result.error.code
        : result.value.replayed
          ? "replayed"
          : "committed",
    });
    return result;
  }

  // ---------------------------------------------------------------------
  // Ledger
  // ---------------------------------------------------------------------

  /** Creates a ledger account. Idempotent; see {@link createAccount}. */
  createAccount(
    accountId: string,
    kind: AccountKind,
  ): Result<CreateAccountOutcome> {
    return capture(() =>
      this.write(() => createAccount(this.sql, accountId, kind)),
    );
  }

  /** Reads a ledger account. */
  getAccount(accountId: string): Result<Account> {
    return capture(() => getAccount(this.sql, accountId));
  }

  /**
   * Moves money between two accounts of this shard, exactly once per
   * transfer id. See {@link applyTransfer}.
   *
   * @param requestId the Worker request that caused this call, so one
   *   transfer can be followed through Worker and shard logs.
   */
  transfer(
    request: TransferRequest,
    requestId: string,
  ): Result<TransferOutcome> {
    const result = capture(() =>
      this.write(() => applyTransfer(this.sql, request)),
    );
    log("info", "transfer", {
      requestId,
      transferId: request.transferId,
      shard: this.ctx.id.name,
      outcome: describeTransferResult(result),
    });
    return result;
  }

  // ---------------------------------------------------------------------
  // Two-phase commit participant. Called by the Coordinator of a
  // cross-shard transfer; see holds.ts for the protocol.
  // ---------------------------------------------------------------------

  /**
   * Phase one: reserve one leg of a transfer. The hold is durable before
   * the reply leaves this object, so "prepared" is a promise that survives
   * eviction. Also arms the alarm that will ask the coordinator for the
   * decision if none arrives.
   */
  async prepareTransfer(
    leg: TransferLeg,
    requestId: string,
  ): Promise<Result<PrepareOutcome>> {
    const result = capture(() =>
      this.write(() =>
        prepareLeg(this.sql, leg, Date.now() + IN_DOUBT_TIMEOUT_MS),
      ),
    );
    this.logLeg("prepare", leg.transferId, leg.accountId, requestId, result);
    // A storage operation: awaiting it does not let other requests in, and
    // it commits together with the hold written above.
    await this.scheduleAlarm();
    return result;
  }

  /** Phase two: turn the hold into a ledger entry. Idempotent. */
  commitTransfer(
    transferId: string,
    accountId: string,
    requestId: string,
  ): Result<void> {
    const result = capture(() =>
      this.write(() => commitLeg(this.sql, transferId, accountId)),
    );
    this.logLeg("commit", transferId, accountId, requestId, result);
    return result;
  }

  /** Phase two: drop the hold. Idempotent. */
  abortTransfer(
    transferId: string,
    accountId: string,
    requestId: string,
  ): Result<void> {
    const result = capture(() =>
      this.write(() => abortLeg(this.sql, transferId, accountId)),
    );
    this.logLeg("abort", transferId, accountId, requestId, result);
    return result;
  }

  /**
   * The shard's one alarm does all of its background work, in order:
   *
   *  1. In-doubt resolution. A hold that has waited longer than expected
   *     for its decision (the coordinator may have crashed, or a prepare
   *     may have arrived after the transaction was over) is settled by
   *     asking its coordinator.
   *  2. Log shipping. Unshipped change records are copied to R2.
   *  3. A snapshot, when enough has changed since the last one.
   *
   * One alarm per object, so the work lives in tables (holds, changelog)
   * and the alarm is pointed at whichever is due first.
   *
   * Never throws (a throwing alarm is dropped by the platform after 6
   * retries): each part handles its own errors, and the alarm is always
   * set again while work remains.
   */
  override async alarm(): Promise<void> {
    this.alarmAt = null;
    try {
      for (const hold of dueHolds(this.sql, Date.now(), IN_DOUBT_BATCH_SIZE)) {
        await this.resolveHold(hold);
      }
    } catch (error) {
      log("error", "in-doubt resolution failed", errorFields(error));
    }
    try {
      await shipLog(
        this.env.BACKUPS,
        this.shardName(),
        this.sql,
        SHIP_SEGMENTS_PER_ALARM,
      );
      const { snapshotLsn } = readBackupState(this.sql);
      if (currentLsn(this.sql) - snapshotLsn >= SNAPSHOT_EVERY_RECORDS) {
        await writeSnapshot(this.env.BACKUPS, this.shardName(), this.sql);
      }
    } catch (error) {
      log("error", "backup to R2 failed", {
        shard: this.shardName(),
        ...errorFields(error),
      });
    }
    await this.scheduleAlarm();
  }

  // ---------------------------------------------------------------------
  // Backup and restore. See changelog.ts and backup.ts.
  // ---------------------------------------------------------------------

  /** Reports how far logging, shipping and snapshots have got. */
  backupStatus(): BackupStatus {
    return {
      shard: this.shardName(),
      currentLsn: currentLsn(this.sql),
      pendingRecords: unshippedCount(this.sql),
      ...readBackupState(this.sql),
    };
  }

  /**
   * Ships every pending change record to R2 now, instead of waiting for
   * the alarm. For operators before maintenance, and for tests.
   */
  async flushLog(): Promise<BackupStatus> {
    while (unshippedCount(this.sql) > 0) {
      await shipLog(this.env.BACKUPS, this.shardName(), this.sql, 1);
    }
    return this.backupStatus();
  }

  /** Writes a complete snapshot of this shard to R2 now. */
  takeSnapshot(): Promise<SnapshotManifest> {
    return writeSnapshot(this.env.BACKUPS, this.shardName(), this.sql);
  }

  /**
   * Rebuilds this shard from the R2 backup of `sourceShard`, as of
   * `target`. Only an untouched shard may be restored into: restoring over
   * live data would silently mix two histories.
   *
   * The rebuilt shard is a copy for inspection or recovery. It is not in
   * the shard map, so it receives no traffic until an operator decides
   * what to do with it.
   */
  async restoreFrom(
    sourceShard: string,
    target: RestoreTarget,
  ): Promise<Result<RestoreReport>> {
    if (currentLsn(this.sql) > 0) {
      return {
        ok: false,
        error: {
          code: "restore_target_not_empty",
          reason: `shard ${this.shardName()} already holds data; restore into a new shard name`,
        },
      };
    }
    try {
      const report = await restoreFromBackup(
        this.env.BACKUPS,
        sourceShard,
        this.sql,
        (apply) => this.write(apply),
        target,
      );
      log("info", "shard restored from backup", {
        shard: this.shardName(),
        sourceShard,
        ...report,
      });
      return { ok: true, value: report };
    } catch (error) {
      if (error instanceof DomainError) {
        return {
          ok: false,
          error: { code: error.code, reason: error.message },
        };
      }
      throw error;
    }
  }

  /** Fingerprints this shard's data, to compare a rebuilt copy with it. */
  digest(): Record<string, TableDigest> {
    return digestTables(this.sql);
  }

  /**
   * The platform's own point-in-time recovery, as a second line of defence
   * behind the R2 backup: a bookmark naming the current state of this
   * object's storage (retained by Cloudflare for 30 days).
   *
   * Not available in local development, where this reports
   * `recovery_unavailable`. NOT verified by the test suite for that reason.
   */
  async platformBookmark(): Promise<Result<string>> {
    try {
      return { ok: true, value: await this.ctx.storage.getCurrentBookmark() };
    } catch (error) {
      return recoveryUnavailable(error);
    }
  }

  /**
   * Arranges for this object's storage to be rewound, at its next restart,
   * to a bookmark or to a point in time. Returns a bookmark for the state
   * just before the rewind, so the rewind itself can be undone. Nothing
   * changes until {@link restartForRecovery} is called.
   *
   * Not available in local development. NOT verified by the test suite.
   */
  async stagePlatformRecovery(target: {
    bookmark?: string;
    time?: number;
  }): Promise<Result<string>> {
    try {
      const bookmark =
        target.bookmark ??
        (await this.ctx.storage.getBookmarkForTime(target.time ?? Date.now()));
      return {
        ok: true,
        value: await this.ctx.storage.onNextSessionRestoreBookmark(bookmark),
      };
    } catch (error) {
      return recoveryUnavailable(error);
    }
  }

  /**
   * Restarts this object so that a staged recovery takes effect. The call
   * itself fails with an exception: that is the restart.
   */
  restartForRecovery(): void {
    this.ctx.abort("restarting to complete point-in-time recovery");
  }

  /** Lists one page of an account's entries. See {@link listEntries}. */
  listEntries(
    accountId: string,
    after: number,
    limit: number,
  ): Result<EntryPage> {
    return capture(() => listEntries(this.sql, accountId, after, limit));
  }

  /** Checks the ledger rows of this shard. Read-only. */
  auditLedger(): LedgerAudit {
    return auditLedger(this.sql);
  }

  /** One page of this shard's entries, for the cluster-wide pairing check. */
  listEntryLegs(
    after: { readonly accountId: string; readonly version: number } | null,
  ): EntryLegPage {
    return listEntryLegs(this.sql, after);
  }

  // ---------------------------------------------------------------------
  // Slot ownership and migration. Called only by the Directory, which
  // drives the transitions in the order documented in slots.ts. Every
  // method is idempotent so the Directory can retry after any failure.
  // ---------------------------------------------------------------------

  /** Bootstrap: take ownership of slots this shard has no record of. */
  assignSlots(slots: readonly number[], mapVersion: number): void {
    this.write(() => assignSlots(this.sql, slots, mapVersion));
  }

  /** Source: stop serving `slot` so that it can be copied. */
  beginSlotExport(slot: number): Result<void> {
    return capture(() => this.write(() => beginExport(this.sql, slot)));
  }

  /** Source: read one page of the frozen slot. */
  exportSlotPage(slot: number, cursor: SlotCursor): Result<SlotPage> {
    return capture(() => {
      requireState(this.sql, slot, "exporting", "export a page of");
      return exportSlotPage(this.sql, slot, cursor);
    });
  }

  /**
   * Target: get ready to receive `slot`. Rows left behind by an earlier,
   * unfinished import of the same slot are cleared when the import starts
   * (not when it is retried), so a retry never discards copied pages.
   */
  beginSlotImport(slot: number): Result<void> {
    return capture(() =>
      this.write(() => {
        const wasImporting = this.slotIs(slot, "importing");
        beginImport(this.sql, slot);
        if (!wasImporting) {
          purgeSlot(this.sql, slot);
        }
      }),
    );
  }

  /** Target: store one page. Applying the same page twice is harmless. */
  importSlotPage(slot: number, page: SlotPage): Result<void> {
    return capture(() =>
      this.write(() => {
        requireState(this.sql, slot, "importing", "import a page into");
        importSlotPage(this.sql, slot, page);
      }),
    );
  }

  /**
   * Target: the copy is complete and the new map is committed; serve. Holds
   * that arrived with the slot need this shard's alarm to watch them.
   */
  async activateSlot(slot: number, mapVersion: number): Promise<Result<void>> {
    const result = capture(() =>
      this.write(() => activateSlot(this.sql, slot, mapVersion)),
    );
    await this.scheduleAlarm();
    return result;
  }

  /**
   * Source: the target owns the slot now. Marks it released and deletes its
   * rows in one transaction, so the shard never holds data for a slot it
   * has given up without knowing it.
   */
  releaseSlot(slot: number, mapVersion: number): Result<void> {
    return capture(() =>
      this.write(() => {
        if (releaseSlot(this.sql, slot, mapVersion)) {
          purgeSlot(this.sql, slot);
        }
      }),
    );
  }

  /** Lists this shard's slot records. For audits, operators and tests. */
  listSlots(): SlotRecord[] {
    return listSlots(this.sql);
  }

  // ---------------------------------------------------------------------

  /**
   * Asks the coordinator of one hold for its decision and applies it.
   *
   * The call to the coordinator is an await on another object, so other
   * requests may run meanwhile (including the very commit or abort this is
   * asking about). The decision is therefore applied in a fresh synchronous
   * transaction that re-reads the hold; commit and abort are idempotent.
   */
  private async resolveHold(hold: Hold): Promise<void> {
    try {
      const decision = await withRetry(() =>
        this.coordinator(hold.transferId).resolve(),
      );
      const applied = capture(() =>
        this.write(() => this.applyDecision(hold, decision)),
      );
      log("info", "in-doubt hold resolved", {
        transferId: hold.transferId,
        accountId: hold.accountId,
        shard: this.ctx.id.name,
        decision,
        // A failure here means the slot is frozen or has moved away; the
        // hold travels with it and its new owner will resolve it.
        outcome: applied.ok ? "ok" : applied.error.code,
      });
    } catch (error) {
      log("warn", "in-doubt inquiry failed", {
        transferId: hold.transferId,
        ...errorFields(error),
      });
    }
  }

  private applyDecision(hold: Hold, decision: Decision): void {
    if (decision === "commit") {
      commitLeg(this.sql, hold.transferId, hold.accountId);
    } else if (decision === "abort") {
      abortLeg(this.sql, hold.transferId, hold.accountId);
    } else {
      // Still undecided: look again later, and let other holds go first.
      requireOwned(this.sql, slotOf(hold.accountId));
      deferHold(this.sql, hold, Date.now() + IN_DOUBT_RETRY_DELAY_MS);
    }
  }

  /**
   * Runs a write in one synchronous SQLite transaction and makes sure the
   * alarm will ship the change records it produced. Every write of this
   * class goes through here, so no change can be left unshipped for lack
   * of an alarm.
   */
  private write<T>(apply: () => T): T {
    const result = this.ctx.storage.transactionSync(apply);
    this.armShipping();
    return result;
  }

  /**
   * Ensures an alarm is pending no later than one shipping delay from now.
   *
   * `alarmAt` is an in-memory note of the pending alarm, kept only to avoid
   * a storage write on every request. Losing it on eviction is harmless:
   * the alarm itself is durable, and the next write simply sets it again.
   */
  private armShipping(): void {
    const wanted = Date.now() + LOG_SHIP_DELAY_MS;
    if (this.alarmAt !== null && this.alarmAt <= wanted) {
      return;
    }
    this.alarmAt = wanted;
    // A storage write, queued with the transaction that just committed and
    // covered by the same output gate. waitUntil keeps the promise owned.
    this.ctx.waitUntil(this.ctx.storage.setAlarm(wanted));
  }

  /**
   * Points the alarm at whichever work is due first: the earliest hold
   * check, or shipping when records are waiting. Leaves it unset when
   * there is nothing to do. The minimum delay keeps a hold that cannot be
   * resolved right now from spinning the alarm.
   */
  private async scheduleAlarm(): Promise<void> {
    const now = Date.now();
    const holdCheck = nextHoldCheck(this.sql);
    const candidates = [
      ...(holdCheck === null
        ? []
        : [Math.max(holdCheck, now + IN_DOUBT_RETRY_DELAY_MS)]),
      ...(unshippedCount(this.sql) > 0 ? [now + LOG_SHIP_DELAY_MS] : []),
    ];
    if (candidates.length === 0) {
      return;
    }
    this.alarmAt = Math.min(...candidates);
    await this.ctx.storage.setAlarm(this.alarmAt);
  }

  /**
   * The name this shard was addressed by; its prefix in the backup bucket.
   * Shards are always reached by name, so the fallback to the id is only
   * for completeness.
   */
  private shardName(): string {
    return this.ctx.id.name ?? this.ctx.id.toString();
  }

  /** A fresh stub per call: a stub may be broken after an exception. */
  private coordinator(transferId: string): DurableObjectStub<Coordinator> {
    return this.env.COORDINATOR.getByName(transferId);
  }

  private logLeg(
    phase: string,
    transferId: string,
    accountId: string,
    requestId: string,
    result: Result<unknown>,
  ): void {
    log("info", `transfer ${phase}`, {
      requestId,
      transferId,
      accountId,
      shard: this.ctx.id.name,
      outcome: result.ok ? (result.value ?? "ok") : result.error.code,
    });
  }

  /** The current version of a key, or null when it does not exist. */
  private currentVersion(key: string): number | null {
    // readKeys returns exactly one item per requested key.
    return (readKeys(this.sql, [key], null).items[0] as KvItem).version;
  }

  /** A single-key commit whose only "read" is the write condition. */
  private commitOne(
    key: string,
    value: string | null,
    condition: WriteCondition,
    idempotencyKey: string,
  ): KvCommitOutcome {
    const reads: KvRead[] =
      condition.kind === "any"
        ? []
        : [
            {
              key,
              version: condition.kind === "absent" ? null : condition.version,
            },
          ];
    return commitKeys(
      this.sql,
      {
        reads,
        writes: [{ key, value }],
        idempotencyKey,
        // Enough to tell a retry from a key reused for another write. A
        // cheap synchronous hash, since this runs inside the transaction.
        fingerprint: [
          key,
          condition.kind,
          condition.kind === "version" ? condition.version : "",
          value === null ? "delete" : hash32(value),
        ].join("|"),
      },
      "precondition_failed",
      Date.now(),
    );
  }

  private slotIs(slot: number, state: SlotRecord["state"]): boolean {
    return findSlot(this.sql, slot)?.state === state;
  }
}

/** A short label for the transfer log line. */
function describeTransferResult(result: Result<TransferOutcome>): string {
  if (!result.ok) {
    return result.error.code;
  }
  return result.value.replayed ? "replayed" : "committed";
}

/** Reports that platform point-in-time recovery cannot be used here. */
function recoveryUnavailable(error: unknown): Result<never> {
  return {
    ok: false,
    error: {
      code: "recovery_unavailable",
      reason: `platform point-in-time recovery is not available: ${
        error instanceof Error ? error.message : String(error)
      }`,
    },
  };
}
