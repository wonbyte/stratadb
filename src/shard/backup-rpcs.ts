/**
 * The Shard's backup and restore RPCs: one class of its chain (see
 * shard.ts).
 */

import { ownedBucket } from "../core/bucket-owner";
import {
  pruneBackups,
  restoreFromBackup,
  shipLog,
  snapshotInProgress,
  writeSnapshot,
  type RestoreReport,
  type RestoreTarget,
  type SnapshotManifest,
} from "../backup/backup";
import {
  currentLsn,
  digestTables,
  LOGGED_TABLES,
  readBackupState,
  hasUnshipped,
  unshippedCount,
  type BackupState,
  type TableDigest,
} from "../backup/changelog";
import { capture, DomainError, type Result } from "../core/errors";
import { exportPendingCount, readExportState } from "../backup/export";
import {
  abortLeg,
  commitLeg,
  listHolds,
  type Hold,
  type TransferLeg,
} from "../ledger/holds";
import { findEntry } from "../ledger/ledger";
import { latestItem, scanKeys, type KvScanPage, type KvItem } from "../kv/kv";
import {
  abortKvPart,
  commitKvPart,
  listParts,
  type KvPartRef,
  type PreparedPart,
} from "../kv/txn";
import { errorFields, log } from "../core/log";
import { runMigrations } from "../core/migrations";
import { slotOf } from "../slots/partition";
import { trimCopy } from "./promotion";
import { withRetry } from "../core/retry";
import { directoryStub } from "../cluster/residency";
import { listSlots } from "../slots/ownership";
import { SHARD_MIGRATIONS } from "./schema";
import { ShardPlacement } from "./placement-rpcs";

/**
 * A snapshot is taken once this many changes have been logged since the
 * last one, which bounds how much log a restore has to replay...
 */
export const SNAPSHOT_EVERY_RECORDS = 50_000;
/**
 * ...but no more often than this, in milliseconds. A snapshot copies the
 * whole shard, so on a large, busy shard a records-only rule would copy
 * gigabytes every few minutes. Replaying up to an hour of log is cheap by
 * comparison.
 */
export const SNAPSHOT_MIN_INTERVAL_MS = 60 * 60 * 1_000;
/**
 * A shard that has changed at all gets a new snapshot at least this often,
 * in milliseconds, however few the changes. Old backup history can only be
 * deleted up to a snapshot (see pruneBackups), so without this a quiet
 * shard would keep its whole log forever.
 */
export const SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

/** A fingerprint of a shard's data and the LSN it describes. */
export interface ShardDigest {
  /**
   * The LSN the fingerprint was taken at, in the same synchronous step, so
   * the two always match. For a rebuilt copy: the SOURCE LSN it was
   * restored to, so that it compares directly with the source's digest.
   */
  readonly lsn: number;
  readonly tables: Record<string, TableDigest>;
}

/** How far logging, shipping and snapshots have got on one shard. */
export interface BackupStatus extends BackupState {
  readonly shard: string;
  /** The LSN of the newest change. */
  readonly currentLsn: number;
  /** Change records not yet in R2. */
  readonly pendingRecords: number;
  /** Whether the export to a pipeline stream is on (export.ts). */
  readonly exportActive: boolean;
  /** Every change record up to this LSN has been exported or skipped. */
  readonly exportedLsn: number;
  /** Change records not yet exported; 0 while the export is off. */
  readonly exportPendingRecords: number;
}

/**
 * The state of this shard's R2 backup, shipping and snapshots on demand,
 * a restore into this shard, and the operations on a restored copy before
 * it is promoted. One class of the Shard's chain (see shard.ts).
 */
export abstract class ShardBackup extends ShardPlacement {
  /**
   * Whether this instance is writing a snapshot. In memory only: after an
   * eviction a snapshot in progress is gone too, so there is nothing to
   * guard against.
   */
  protected snapshotRunning = false;

  /** Whether this instance is restoring into itself. In memory only. */
  protected restoring = false;
  /**
   * Set while `discardCopy` runs (it awaits the Directory, then deletes
   * everything): a restore arriving meanwhile is refused, as one arriving
   * during another restore is.
   */
  private discarding = false;

  /** Serializes concurrent shipLog() calls in this instance. In memory only. */
  private shipping = false;
  private shippingWaiters: (() => void)[] = [];

  // Backup and restore. See changelog.ts and backup.ts.

  /** Reports how far logging, shipping and snapshots have got. */
  backupStatus(): BackupStatus {
    return {
      shard: this.shardName(),
      currentLsn: currentLsn(this.sql),
      pendingRecords: unshippedCount(this.sql),
      ...readBackupState(this.sql),
      ...this.exportStatus(),
    };
  }

  /** The export's part of {@link backupStatus}. */
  private exportStatus(): Pick<
    BackupStatus,
    "exportActive" | "exportedLsn" | "exportPendingRecords"
  > {
    const state = readExportState(this.sql);
    return {
      exportActive: state.active,
      exportedLsn: state.exportedLsn,
      exportPendingRecords: state.active ? exportPendingCount(this.sql) : 0,
    };
  }

  /**
   * The backup bucket, once it is known to be this deployment's: every
   * write and delete in it goes through here (bucket-owner.ts).
   *
   * @throws BucketOwnedElsewhere when another deployment claimed it.
   */
  protected ownedBucket(): Promise<R2Bucket> {
    return ownedBucket(this.env.BACKUPS, this.env.DEPLOYMENT);
  }

  protected async withShippingLock<T>(run: () => Promise<T>): Promise<T> {
    while (this.shipping) {
      // semguard: -typescript/no-await-in-loop -- waits its turn for the shipping lock, again after each wake-up
      await new Promise<void>((resolve) => {
        this.shippingWaiters.push(resolve);
      });
    }
    this.shipping = true;
    try {
      return await run();
    } finally {
      this.shipping = false;
      const next = this.shippingWaiters.shift();
      next?.();
    }
  }

  /**
   * Ships every pending change record to R2 now, instead of waiting for
   * the alarm. For operators before maintenance, and for tests. Ships
   * nothing from a restored copy: it is inert, and what its log holds
   * (a cluster restore's settling, kept for the export) is covered by the
   * snapshot it takes when promoted.
   */
  async flushLog(): Promise<BackupStatus> {
    if (readBackupState(this.sql).restoredFrom !== null) {
      return this.backupStatus();
    }
    const targetLsn = currentLsn(this.sql);
    const bucket = await this.ownedBucket();
    await this.withShippingLock(async () => {
      while (
        readBackupState(this.sql).shippedLsn < targetLsn &&
        hasUnshipped(this.sql)
      ) {
        // semguard: -typescript/no-await-in-loop -- the log is shipped one segment at a time, in LSN order, up to the target
        const shipped = await shipLog(bucket, this.shardName(), this.sql, 1);
        if (shipped.records === 0) {
          break;
        }
      }
    });
    return this.backupStatus();
  }

  /**
   * Writes a complete snapshot of this shard to R2 now.
   * @returns `snapshot_in_progress` when one is already running, and
   *   `invalid_request` for a restored copy that has not been promoted.
   */
  async takeSnapshot(): Promise<Result<SnapshotManifest>> {
    if (readBackupState(this.sql).restoredFrom !== null) {
      // An inert copy keeps no log of its own, so no snapshot of it could
      // ever be completed; once promoted it takes one by itself.
      return {
        ok: false,
        error: {
          code: "invalid_request",
          reason: `${this.shardName()} is a restored copy, which is not backed up until it is promoted`,
        },
      };
    }
    if (this.snapshotRunning) {
      return {
        ok: false,
        error: {
          code: "snapshot_in_progress",
          reason: `a snapshot of ${this.shardName()} is already running`,
        },
      };
    }
    // Finishes the snapshot under way, if there is one: it is as good.
    const manifest = await this.runSnapshot();
    if (manifest === null) {
      // semguard: -domain-errors-not-thrown-over-rpc -- a broken invariant, not a domain failure: the caller retries or reports it
      throw new Error("an unbounded snapshot run stopped early");
    }
    return { ok: true, value: manifest };
  }

  /**
   * Whether the alarm should take a snapshot now. The first one is taken
   * as soon as there is anything to back up: until then a restore depends
   * on every log record since LSN 1, and data written before the change log
   * existed would be missing from it altogether.
   */
  protected snapshotDue(): boolean {
    const { snapshotLsn, snapshotAt } = readBackupState(this.sql);
    const lsn = currentLsn(this.sql);
    if (this.snapshotRunning) {
      return false;
    }
    if (snapshotInProgress(this.sql)) {
      return true; // Carry on with it.
    }
    if (lsn === 0) {
      return false;
    }
    const age = Date.now() - snapshotAt;
    return (
      snapshotLsn === 0 ||
      (lsn - snapshotLsn >= SNAPSHOT_EVERY_RECORDS &&
        age >= SNAPSHOT_MIN_INTERVAL_MS) ||
      (lsn > snapshotLsn && age >= SNAPSHOT_MAX_AGE_MS)
    );
  }

  /**
   * Deletes backup history older than the retention window, after a new
   * snapshot (the only event that can make more of it unnecessary). A
   * failure is logged and left for the next snapshot: it costs storage,
   * never a restore.
   */
  protected async pruneHistory(): Promise<void> {
    try {
      const report = await pruneBackups(
        await this.ownedBucket(),
        this.shardName(),
        Date.now(),
      );
      if (report.deletedSnapshots > 0 || report.deletedLogSegments > 0) {
        log("info", "old backup history deleted", {
          shard: this.shardName(),
          // semguard: -log-fields-flat -- a PruneReport: two LSN counts, a start LSN and a flag
          ...report,
        });
      }
    } catch (error) {
      log("warn", "pruning old backups failed", {
        shard: this.shardName(),
        ...errorFields(error),
      });
    }
  }

  /**
   * Runs (or continues) the snapshot, at most `maxParts` parts of it, never
   * two runs at once in this instance. Each snapshot also gets its own
   * directory in R2 (see backup.ts), so even a second one running elsewhere
   * (after an eviction) cannot mix its parts with this.
   * @returns the manifest once complete, null while parts remain.
   */
  protected async runSnapshot(
    maxParts = Number.POSITIVE_INFINITY,
  ): Promise<SnapshotManifest | null> {
    this.snapshotRunning = true;
    try {
      return await writeSnapshot(
        await this.ownedBucket(),
        this.shardName(),
        this.sql,
        maxParts,
        (bucket, name, sql, maxSegments) =>
          this.withShippingLock(() => shipLog(bucket, name, sql, maxSegments)),
      );
    } finally {
      this.snapshotRunning = false;
    }
  }

  /**
   * Rebuilds this shard from the R2 backup of `sourceShard`, as of
   * `target`. Only an untouched shard may be restored into: restoring over
   * live data would silently mix two histories. A restore that failed part
   * way can be run again into the same shard, from the same source; it
   * starts over.
   *
   * The rebuilt shard is a copy for inspection or recovery. It is not in
   * the shard map, so it receives no traffic until an operator decides
   * what to do with it, and it is inert: its alarm ships nothing to R2 and
   * settles no holds (a restored hold must not commit or abort anything on
   * the live cluster). Its rows are not written to its own change log.
   */
  async restoreFrom(
    sourceShard: string,
    target: RestoreTarget,
  ): Promise<Result<RestoreReport>> {
    const state = readBackupState(this.sql);
    const retry =
      state.restoredFrom === sourceShard && state.restoredLsn === null;
    const untouched = currentLsn(this.sql) === 0 && state.restoredFrom === null;
    // The emptiness check alone is not enough: the restore awaits R2, so a
    // second restore arriving meanwhile would also find the shard empty and
    // both would write into it.
    if (this.restoring || this.discarding || (!retry && !untouched)) {
      return {
        ok: false,
        error: {
          code: "restore_target_not_empty",
          reason: `shard ${this.shardName()} already holds data or is being restored; restore into a new shard name`,
        },
      };
    }
    this.restoring = true;
    try {
      this.ctx.storage.transactionSync(() => {
        for (const spec of LOGGED_TABLES) {
          this.sql.exec(`DELETE FROM ${spec.name}`);
        }
        this.sql.exec("DELETE FROM changelog");
        this.sql.exec(
          `UPDATE backup_state
           SET restored_from = ?, restored_lsn = NULL, restore_done = 0,
               restored_replaced_at = NULL`,
          sourceShard,
        );
      });
      const report = await restoreFromBackup(
        this.env.BACKUPS,
        sourceShard,
        this.sql,
        (apply) =>
          this.ctx.storage.transactionSync(() => {
            apply();
            // An inert copy keeps no log of its own.
            this.sql.exec("DELETE FROM changelog");
          }),
        target,
      );
      this.recordRestored(report);
      log("info", "shard restored from backup", {
        shard: this.shardName(),
        sourceShard,
        // semguard: -log-fields-flat -- a RestoreReport: LSNs, row counts and a time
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
      // semguard: -domain-errors-not-thrown-over-rpc -- re-throws an infrastructure error: DomainErrors were returned just above
      throw error;
    } finally {
      this.restoring = false;
    }
  }

  /**
   * Deletes a copy rebuilt from a backup (see {@link restoreFrom}), so that
   * a restore drill leaves nothing behind. Afterwards this shard is empty
   * and untouched again. Refused for a live shard and while a restore runs.
   */
  async discardCopy(): Promise<Result<void>> {
    const refused = (reason: string): Result<void> => ({
      ok: false,
      error: { code: "invalid_request", reason },
    });
    if (
      readBackupState(this.sql).restoredFrom === null ||
      this.restoring ||
      this.discarding
    ) {
      return refused(
        `shard ${this.shardName()} is not a finished or failed restored copy; only those can be discarded`,
      );
    }
    // The old shard's slots are fenced for the copy from the first step of
    // a promotion: without the copy they would stay unserved. A promotion
    // planned after this answer finds the copy wiped (it refuses to take
    // over, and the promotion is abandoned, or waits for the copy to be
    // restored as planned); no restore can start while this runs
    // (`discarding`), and the Directory asks a copy what it holds just
    // before it takes over (promotions.ts).
    this.discarding = true;
    try {
      const promotion = await withRetry(() =>
        directoryStub(this.env).promotionOf(this.shardName()),
      );
      // Re-read: the await let other calls in.
      if (readBackupState(this.sql).restoredFrom === null || this.restoring) {
        return refused(
          `shard ${this.shardName()} is no longer a restored copy; only those can be discarded`,
        );
      }
      if (promotion !== null) {
        return refused(
          `shard ${this.shardName()} is being promoted (promotion ${promotion}); it can be discarded once that is over`,
        );
      }
      // deleteAll deletes the alarm too (compatibility date 2026-02-24 on;
      // backup.test.ts checks it).
      this.alarmAt = null;
      const name = this.knownName();
      await this.ctx.storage.deleteAll();
      // deleteAll removed the schema and the kept name too: recreate the
      // schema, empty, and keep the name if it is known (never the id).
      runMigrations(this.ctx.storage, SHARD_MIGRATIONS);
      if (name !== null) {
        this.keepName(name);
      }
      // The clients' suspensions went with the rest: what this instance
      // kept of them in memory too (the Directory hands them again before
      // the copy serves, promotions.ts prepareCopies).
      this.forgetWriters();
      log("info", "restored copy discarded", { shard: this.shardName() });
      return { ok: true, value: undefined };
    } finally {
      this.discarding = false;
    }
  }

  /**
   * Replays more of the source's log into a finished restored copy, up to
   * the end of the transaction at `lsn`, as if it had been restored there
   * in the first place. Only a copy nothing has changed since its restore
   * can be advanced (a cluster restore does so before trimming).
   */
  async advanceRestore(lsn: number): Promise<Result<RestoreReport>> {
    const invalid = (reason: string): Result<RestoreReport> => ({
      ok: false,
      error: { code: "invalid_request", reason },
    });
    const initial = readBackupState(this.sql);
    if (
      initial.restoredFrom === null ||
      initial.restoredLsn === null ||
      initial.restoreChanged ||
      this.restoring
    ) {
      return invalid(
        `shard ${this.shardName()} is not an unchanged, finished restored copy`,
      );
    }
    if (!Number.isSafeInteger(lsn) || lsn < initial.restoredLsn) {
      return invalid(
        `a copy restored to LSN ${initial.restoredLsn} cannot go back to ${lsn}`,
      );
    }
    const promotion = await withRetry(() =>
      directoryStub(this.env).promotionOf(this.shardName()),
    );
    // Re-read: the await let other calls in.
    const state = readBackupState(this.sql);
    if (
      state.restoredFrom === null ||
      state.restoredLsn === null ||
      state.restoreChanged ||
      this.restoring
    ) {
      return invalid(
        `shard ${this.shardName()} is no longer an unchanged, finished restored copy`,
      );
    }
    if (promotion !== null) {
      return invalid(
        `shard ${this.shardName()} is being promoted (promotion ${promotion}); it cannot be advanced while a promotion is in progress`,
      );
    }
    if (lsn < state.restoredLsn) {
      return invalid(
        `a copy restored to LSN ${state.restoredLsn} cannot go back to ${lsn}`,
      );
    }
    const source = state.restoredFrom;
    this.restoring = true;
    try {
      // Marked unfinished meanwhile: a replay that fails part way leaves
      // the copy at no LSN of its source, so it must be restored again.
      this.sql.exec("UPDATE backup_state SET restore_done = 0");
      const report = await restoreFromBackup(
        this.env.BACKUPS,
        source,
        this.sql,
        (apply) =>
          this.ctx.storage.transactionSync(() => {
            apply();
            this.sql.exec("DELETE FROM changelog");
          }),
        { lsn },
        state.restoredLsn,
      );
      this.recordRestored(report);
      const fromLsn: number = state.restoredLsn;
      const toLsn: number = report.restoredLsn;
      const sourceShard: string = source;
      log("info", "restored copy advanced", {
        shard: this.shardName(),
        sourceShard,
        fromLsn,
        toLsn,
      });
      return { ok: true, value: report };
    } catch (error) {
      if (error instanceof DomainError) {
        return {
          ok: false,
          error: { code: error.code, reason: error.message },
        };
      }
      // semguard: -domain-errors-not-thrown-over-rpc -- re-throws an infrastructure error: DomainErrors were returned just above
      throw error;
    } finally {
      this.restoring = false;
    }
  }

  /**
   * Marks a restore finished at `report.restoredLsn`, with when the source
   * replaced that state (see BackupState.restoredReplacedAt): the time R2
   * gives, or, when R2 had no change after it yet, now. A change the
   * source made before now but had not shipped yet is at most a shipping
   * delay older; the bounds a promotion checks leave days for that
   * (staleCopyRefusal, src/shard/promotion.ts).
   */
  private recordRestored(report: RestoreReport): void {
    this.sql.exec(
      `UPDATE backup_state
       SET restored_lsn = ?, restore_done = 1, restored_replaced_at = ?`,
      report.restoredLsn,
      report.replacedAt ?? Date.now(),
    );
  }

  /** Fingerprints this shard's data, to compare a rebuilt copy with it. */
  digest(): ShardDigest {
    const { restoredFrom, restoredLsn } = readBackupState(this.sql);
    return {
      lsn: restoredFrom === null ? currentLsn(this.sql) : (restoredLsn ?? 0),
      tables: digestTables(this.sql),
    };
  }

  // Restored copies in a cluster restore (cluster-restore.ts). Each method
  // works only on a finished restored copy, which stays inert: these
  // changes are not logged (promotion snapshots the copy whole).

  /** Copy: keep only `slots`, as `owned`; drop every other slot's rows. */
  trimRestoredCopy(slots: readonly number[]): Result<void> {
    return this.onRestoredCopy(() => trimCopy(this.sql, slots), true);
  }

  /** Copy: every hold it restored. */
  restoredHolds(): Result<Hold[]> {
    return this.onRestoredCopy(() => listHolds(this.sql));
  }

  /**
   * Copy: for each (account, transfer), the leg it holds as a ledger entry,
   * or null when the transfer is not in the account's ledger.
   */
  restoredEntries(
    keys: readonly { accountId: string; transferId: string }[],
  ): Result<(TransferLeg | null)[]> {
    return this.onRestoredCopy(() =>
      keys.map(({ accountId, transferId }) => {
        const entry = findEntry(this.sql, accountId, transferId);
        return entry === null
          ? null
          : {
              transferId,
              accountId,
              counterparty: entry.counterparty,
              amount: entry.amount,
              attempt: 0,
            };
      }),
    );
  }

  /**
   * Copy: commit or abort restored holds, as decided across the whole
   * restored cluster. Requires a trimmed copy (the slots must be owned).
   */
  settleRestoredHolds(
    decisions: readonly { leg: TransferLeg; commit: boolean }[],
  ): Result<void> {
    return this.onRestoredCopy(
      () => {
        for (const { leg, commit } of decisions) {
          if (commit) {
            commitLeg(this.sql, leg);
          } else {
            abortLeg(this.sql, leg, null);
          }
        }
      },
      true,
      true,
    );
  }

  /** Copy: every multi-slot transaction part it restored as prepared. */
  restoredKvParts(): Result<PreparedPart[]> {
    return this.onRestoredCopy(() => listParts(this.sql));
  }

  /**
   * Copy: which of these transactions it has a commit record for. A
   * single-key write may have used the same idempotency key as a
   * multi-slot transaction (its record is kept in its own slot, so the
   * transaction could still prepare elsewhere): a record counts only when
   * its fingerprint is the transaction's, and, when a slot is given, it
   * is in that slot. A bare id (from an older caller) matches by id alone.
   */
  restoredKvCommits(
    txns: readonly (
      string | { txnId: string; fingerprint: string; slot?: number }
    )[],
  ): Result<string[]> {
    return this.onRestoredCopy(() =>
      txns
        .filter((txn) =>
          typeof txn === "string"
            ? this.sql
                .exec(
                  "SELECT 1 FROM kv_commits WHERE idempotency_key = ? LIMIT 1",
                  txn,
                )
                .toArray().length > 0
            : txn.slot === undefined
              ? this.sql
                  .exec(
                    `SELECT 1 FROM kv_commits
                     WHERE idempotency_key = ? AND fingerprint = ? LIMIT 1`,
                    txn.txnId,
                    txn.fingerprint,
                  )
                  .toArray().length > 0
              : this.sql
                  .exec(
                    `SELECT 1 FROM kv_commits WHERE slot = ?
                     AND idempotency_key = ? AND fingerprint = ? LIMIT 1`,
                    txn.slot,
                    txn.txnId,
                    txn.fingerprint,
                  )
                  .toArray().length > 0,
        )
        .map((txn) => (typeof txn === "string" ? txn : txn.txnId)),
    );
  }

  /**
   * Copy: each key's latest item, or null when its slot is not in this
   * copy (the copy has no say about it), for restoring keys into the live
   * cluster (restore-keys.ts).
   */
  restoredItems(keys: readonly string[]): Result<(KvItem | null)[]> {
    return this.onRestoredCopy(() => {
      const held = new Set(
        listSlots(this.sql)
          .filter(
            (record) =>
              record.state === "owned" || record.state === "exporting",
          )
          .map((record) => record.slot),
      );
      const now = Date.now();
      return keys.map((key) =>
        held.has(slotOf(key)) ? latestItem(this.sql, key, now) : null,
      );
    });
  }

  /** Copy: a page of the live keys under a prefix (see kv.scanKeys). */
  restoredScan(scan: {
    prefix: string;
    after: string | null;
    limit: number;
  }): Result<KvScanPage> {
    return this.onRestoredCopy(() =>
      scanKeys(
        this.sql,
        { ...scan, snapshot: null, withValues: true },
        { now: Date.now(), waitForCommits: false, allowExporting: true },
      ),
    );
  }

  /** Copy: commit or abort restored parts, as decided cluster-wide. */
  settleRestoredKvParts(
    decisions: readonly { part: KvPartRef; commit: boolean }[],
  ): Result<void> {
    return this.onRestoredCopy(
      () => {
        for (const { part, commit } of decisions) {
          if (commit) {
            commitKvPart(this.sql, part, Date.now());
          } else {
            abortKvPart(this.sql, part, null);
          }
        }
      },
      true,
      true,
    );
  }

  /**
   * Runs `apply` in one transaction on a finished restored copy, keeping
   * what it logs out of the copy's change log like the restore itself
   * does; with `keepLog`, what it logs stays there instead, for the
   * export: a cluster restore's settling commits holds and transaction
   * parts the copies' sources may never have exported as committed (or
   * exported after the restore point, which the promotion discards), so
   * a promoted copy exports these changes first (promotion-rpcs.ts
   * promoteCopy). Nothing else adds to a copy's log, and nothing ships
   * it: the snapshot taken at promotion covers them.
   */
  private onRestoredCopy<T>(
    apply: () => T,
    changes = false,
    keepLog = false,
  ): Result<T> {
    const state = readBackupState(this.sql);
    if (
      state.restoredFrom === null ||
      state.restoredLsn === null ||
      this.restoring
    ) {
      return {
        ok: false,
        error: {
          code: "invalid_request",
          reason: `shard ${this.shardName()} is not a finished restored copy`,
        },
      };
    }
    return capture(() =>
      this.ctx.storage.transactionSync(() => {
        const before = currentLsn(this.sql);
        const value = apply();
        if (!keepLog) {
          this.sql.exec("DELETE FROM changelog WHERE lsn > ?", before);
        }
        if (changes) {
          this.sql.exec("UPDATE backup_state SET restore_done = 2");
        }
        return value;
      }),
    );
  }
}
