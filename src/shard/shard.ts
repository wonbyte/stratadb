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
 *    this shard owns the slot of the key (see slots/ownership.ts). The caller's shard
 *    map is never trusted.
 *  - Domain failures are RETURNED as a `Result`, never thrown across RPC
 *    (see errors.ts). Anything that throws is a bug or an infrastructure
 *    fault.
 *  - No state lives in instance fields. Fields vanish on eviction; SQLite
 *    does not.
 *
 * One RPC surface, split by area: `Shard` is the last of a chain of
 * classes, one file each, each extending the one before it and adding
 * one area's RPCs with the helpers only that area uses:
 *  - base.ts, ShardBase: storage, the write path, alarm scheduling;
 *  - data-rpcs.ts, ShardData: key-value, ledger, two-phase commit parts,
 *    in-doubt resolution, audits;
 *  - branch-rpcs.ts, ShardBranches: branches of key prefixes;
 *  - slot-rpcs.ts, ShardSlots: slot ownership and moves;
 *  - placement-rpcs.ts, ShardPlacement: a placement's carves of slots;
 *  - backup-rpcs.ts, ShardBackup: backups, restores, restored copies;
 *  - promotion-rpcs.ts, ShardPromotion: promotions, large values' heirs,
 *    the orphan sweep's questions;
 *  - coordination-rpcs.ts, ShardCoordination: leases and work queues;
 *  - feed-rpcs.ts, ShardFeeds: the search index and the change push;
 *  - here, Shard: the alarm and the background work it runs.
 * Workers RPC serves every public method of the prototype chain, so
 * callers see one class, as before the split. Members a later class
 * uses are protected; the rest stay private to their class.
 */

import { shipLog } from "../backup/backup";
import {
  readBackupState,
  truncateLog,
  unshippedCount,
} from "../backup/changelog";
import {
  capExportBacklog,
  EXPORT_BACKLOG_ALERT_RECORDS,
  EXPORT_BACKLOG_MAX_BYTES,
  EXPORT_BACKLOG_MAX_RECORDS,
  EXPORT_MAX_BATCHES_PER_ALARM,
  EXPORT_RECORDS_PER_ALARM,
  exportBacklog,
  hasExportPending,
  logBytesBetween,
  exportRefusal,
  exportBatch,
  readExportState,
  setExportActive,
  type ExportBatchReport,
  type ExportSink,
} from "../backup/export";
import { dueHolds, nextLostLegExpiry, sweepLostLegs } from "../ledger/holds";
import { collectGarbage, slotsWithExpiredKeys } from "../kv/kv";
import { dueParts } from "../kv/txn";
import {
  BRANCH_SWEEP_BATCH,
  earliestBranchExpiry,
  sweepBranches,
} from "../kv/branches";
import { blobObjectId, blobObjectKey, blobSize } from "../kv/large-values";
import { errorFields, errorNameFields, log } from "../core/log";
import { recordExport } from "../core/observability";
import { withRetry } from "../core/retry";
import { directoryStub, holdIfStranded, shardStub } from "../cluster/residency";
import { allShards } from "../cluster/shard-map";
import { ShardFeeds } from "./feed-rpcs";

/** Log segments one alarm run uploads before yielding to a fresh run. */
const SHIP_SEGMENTS_PER_ALARM = 8;
/**
 * Snapshot parts one alarm run uploads before yielding to a fresh run (a
 * part is at most SNAPSHOT_PART_ROWS rows or BACKUP_OBJECT_BYTES). Keeps
 * each run well inside the platform's limits however large the shard; a
 * larger snapshot simply takes several runs.
 */
export const SNAPSHOT_PARTS_PER_ALARM = 32;
/**
 * Unshipped change records above which the alarm logs an error on every
 * run. Records accumulate in the shard (counting against its storage) for
 * as long as R2 cannot be written, so this needs a person's attention.
 */
export const BACKUP_BACKLOG_ALERT_RECORDS = 10_000;
/** Slots one alarm run sweeps for expired keys. */
const EXPIRY_SLOTS_PER_ALARM = 16;
/** R2 objects of large values one alarm run deletes (one batch call). */
const BLOB_DELETES_PER_ALARM = 500;
/**
 * How long a shard waits before trying the trash again after a pass that
 * deleted nothing (slots were moving, or a check failed), doubling up to
 * the maximum. Without it the alarm would come back every second, each
 * time asking the Directory for its status, for as long as a rebalance
 * runs.
 */
export const BLOB_RETRY_MIN_MS = 15_000;
export const BLOB_RETRY_MAX_MS = 10 * 60_000;
/**
 * How long a shard waits before sending to the export stream again after a
 * send failed, doubling up to the maximum (export.ts). The records stay in
 * the log meanwhile.
 */
export const EXPORT_RETRY_MIN_MS = 15_000;
export const EXPORT_RETRY_MAX_MS = 10 * 60_000;
/** Expired tombstones of lost legs one alarm run deletes. */
const LOST_LEG_SWEEP_BATCH = 500;

/** Holds looked into per alarm run, to bound the work of one run. */
const IN_DOUBT_BATCH_SIZE = 50;

/**
 * A SQLite-backed shard: the class the SHARD binding serves, the last of
 * the chain in the module comment. See there for its concurrency rules.
 */
export class Shard extends ShardFeeds {
  /** The next wait of the trash (blobRetryAt), doubling up to the maximum. */
  private blobRetryDelay = BLOB_RETRY_MIN_MS;
  /** The same for the export stream (see exportRetryAt). */
  private exportRetryDelay = EXPORT_RETRY_MIN_MS;
  /** Whether this instance logged that the residency rule refused the export. */
  private exportRefusalLogged = false;
  /**
   * The bytes of the export's backlog counted so far (exportBacklogBytes):
   * of the records in `(exportedLsn, countedTo]`. In memory; counted again
   * after an eviction, or once the cursor moved.
   */
  private exportBytesCounted: {
    readonly exportedLsn: number;
    readonly countedTo: number;
    readonly bytes: number;
  } | null = null;

  /**
   * The shard's one alarm does all of its background work, in order:
   *
   *  1. In-doubt resolution. A hold that has waited longer than expected
   *     for its decision (the coordinator may have crashed, or a prepare
   *     may have arrived after the transaction was over) is settled by
   *     asking its coordinator.
   *  2. Log shipping. Unshipped change records are copied to R2.
   *  3. A snapshot, when enough has changed since the last one.
   *  4. The export, when a pipeline binding is configured (export.ts):
   *     changes the stream has not taken yet are sent to it.
   *  5. The feeds, when an operator enabled them (feed-rpcs.ts): the
   *     search index follows the log, and changes are pushed to a queue.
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
    // An object of the deployment's earlier jurisdiction (residency.ts).
    const held = await holdIfStranded(this.ctx, this.env, this.env.SHARD);
    if (held !== null) {
      this.alarmAt = held;
      return;
    }
    if (readBackupState(this.sql).restoredFrom !== null) {
      return; // An inert copy (see restoreFrom).
    }
    try {
      this.syncExportActive();
    } catch (error) {
      log("error", "turning the export on or off failed", errorFields(error));
    }
    try {
      for (const hold of dueHolds(this.sql, Date.now(), IN_DOUBT_BATCH_SIZE)) {
        // semguard: -typescript/no-await-in-loop -- in-doubt holds are resolved one at a time, each asking its coordinator; a failure stops the batch until the next alarm
        await this.resolveHold(hold);
      }
      for (const part of dueParts(this.sql, Date.now(), IN_DOUBT_BATCH_SIZE)) {
        // semguard: -typescript/no-await-in-loop -- in-doubt parts are resolved one at a time, each asking its coordinator; a failure stops the batch until the next alarm
        await this.resolvePart(part);
      }
    } catch (error) {
      log("error", "in-doubt resolution failed", errorFields(error));
    }
    try {
      // Only when one is due: a write arms the alarm again (base.ts), so
      // an unconditional sweep would wake an idle shard every second.
      const lostLegDue = nextLostLegExpiry(this.sql);
      if (lostLegDue !== null && lostLegDue <= Date.now()) {
        this.write(() =>
          sweepLostLegs(this.sql, Date.now(), LOST_LEG_SWEEP_BATCH),
        );
      }
    } catch (error) {
      log("error", "lost-leg sweep failed", errorFields(error));
    }
    try {
      await this.sweepExpired();
    } catch (error) {
      log("error", "expired-key sweep failed", errorFields(error));
    }
    // Whether the shard holds branches: one statement (an index step),
    // and nothing more for branches on a shard without one due.
    let branches = false;
    try {
      // The branch tables have no change log: no write() bookkeeping.
      const due = earliestBranchExpiry(this.sql);
      branches = due !== null;
      if (due !== null && due <= Date.now()) {
        this.ctx.storage.transactionSync(() =>
          sweepBranches(this.sql, Date.now(), BRANCH_SWEEP_BATCH),
        );
      }
    } catch (error) {
      log("error", "expired-branch sweep failed", errorFields(error));
    }
    try {
      await this.withShippingLock(async () =>
        shipLog(
          await this.ownedBucket(),
          this.shardName(),
          this.sql,
          SHIP_SEGMENTS_PER_ALARM,
        ),
      );
      if (this.snapshotDue()) {
        const finished = await this.runSnapshot(SNAPSHOT_PARTS_PER_ALARM);
        if (finished !== null) {
          await this.pruneHistory();
        }
      }
    } catch (error) {
      log("error", "backup to R2 failed", {
        shard: this.shardName(),
        ...errorFields(error),
      });
    }
    try {
      await this.exportChanges();
    } catch (error) {
      log("error", "export to the pipeline stream failed", {
        shard: this.shardName(),
        ...errorNameFields(error),
      });
    }
    // The search index and the change push: nothing unless enabled.
    await this.runFeeds();
    if (readExportState(this.sql).active) {
      const exportBacklogRecords: number = exportBacklog(this.sql);
      if (exportBacklogRecords >= EXPORT_BACKLOG_ALERT_RECORDS) {
        log(
          "error",
          "export backlog: change records are not reaching the stream",
          {
            shard: this.shardName(),
            backlogRecords: exportBacklogRecords,
          },
        );
      }
    }
    // The search index and the push, when either trails the log.
    this.alertFeedLag();
    const backlog: number = unshippedCount(this.sql);
    if (backlog >= BACKUP_BACKLOG_ALERT_RECORDS) {
      log("error", "backup backlog: change records are not reaching R2", {
        shard: this.shardName(),
        pendingRecords: backlog,
      });
    }
    await this.scheduleAlarm();
    // After it: scheduleAlarm knows nothing of branches, so that no
    // other path pays a query for them (branch-rpcs.ts).
    if (branches) {
      await this.armBranchExpiry();
    }
  }

  /**
   * Collects values past their time-to-live in slots no write has visited,
   * and deletes the R2 objects of large values no restore can need any
   * more. A bounded amount per alarm run.
   */
  private async sweepExpired(): Promise<void> {
    const now = Date.now();
    for (const slot of slotsWithExpiredKeys(
      this.sql,
      now,
      EXPIRY_SLOTS_PER_ALARM,
    )) {
      this.write(() => {
        if (this.slotIs(slot, "owned")) {
          collectGarbage(this.sql, slot, now);
        }
      });
    }
    const due = this.sql
      .exec<{ blob: string }>(
        "SELECT blob FROM blob_trash WHERE delete_after <= ? ORDER BY delete_after LIMIT ?",
        now,
        BLOB_DELETES_PER_ALARM,
      )
      .toArray()
      .map((row) => row.blob);
    // An alarm that came for something else (shipping the log, say) does
    // not try the trash again before its wait is over.
    if (due.length > 0 && now >= this.blobRetryAt) {
      // Pushed back now, so that any return or throw below waits; cleared
      // once the pass has gone through.
      this.blobRetryAt = now + this.blobRetryDelay;
      this.blobRetryDelay = Math.min(
        this.blobRetryDelay * 2,
        BLOB_RETRY_MAX_MS,
      );
      // Resolve bucket ownership before liveness checks so we never do
      // cluster-wide RPCs or delete from a bucket owned by another deployment.
      const bucket = await this.ownedBucket();
      const beforeHeirs = this.blobHeirs();
      const directory = directoryStub(this.env);
      const beforeStatus = await withRetry(() => directory.status());
      if (beforeStatus.moves.length > 0 || beforeStatus.promotion !== null) {
        // Slots are changing hands: defer deletion until the map is stable.
        return;
      }
      const self = this.shardName();
      // Placements' shards too: a version carved to one may still refer
      // to the object (as the orphan sweep asks them, allShards).
      const shardsToCheck = new Set<string>([
        ...allShards(beforeStatus.map),
        ...beforeHeirs,
      ]);
      shardsToCheck.delete(self);

      const kept = new Set<string>();
      for (const blob of due) {
        const id = blobObjectId(blob);
        if (
          this.sql
            .exec(
              `SELECT 1 FROM kv_versions
               WHERE blob IS NOT NULL AND substr(blob, instr(blob, ':') + 1) = ?
               LIMIT 1`,
              id,
            )
            .toArray().length > 0
        ) {
          kept.add(blob);
        }
      }
      const remaining = due.filter((blob) => !kept.has(blob));
      if (remaining.length > 0 && shardsToCheck.size > 0) {
        const answers = await Promise.all(
          [...shardsToCheck].map((shard) =>
            withRetry(() => shardStub(this.env, shard).blobsInUse(remaining)),
          ),
        );
        answers.flat().forEach((blob) => kept.add(blob));
      }
      // Re-check heirs and the directory fence after awaits so a concurrent
      // fenceForPromotion() or slot move / promotion cannot slip past.
      const beforeHeirSet = new Set(beforeHeirs);
      if (this.blobHeirs().some((heir) => !beforeHeirSet.has(heir))) {
        return;
      }
      const afterStatus = await withRetry(() => directory.status());
      if (
        afterStatus.moves.length > 0 ||
        afterStatus.promotion !== null ||
        afterStatus.map.version !== beforeStatus.map.version
      ) {
        return;
      }
      const doomed = due.filter((blob) => !kept.has(blob));
      if (doomed.length > 0) {
        await bucket.delete(doomed.map(blobObjectKey));
        const bytes: number = doomed.reduce(
          (sum, ref) => sum + blobSize(ref),
          0,
        );
        log("info", "large values deleted from the trash", {
          shard: this.shardName(),
          objects: doomed.length,
          bytes,
        });
      }
      for (const blob of due) {
        this.sql.exec("DELETE FROM blob_trash WHERE blob = ?", blob);
      }
      this.blobRetryAt = 0;
      this.blobRetryDelay = BLOB_RETRY_MIN_MS;
    }
  }

  /**
   * The export binding, when the export is configured; null otherwise.
   * Read through here so that a test can hand the shard a fake one.
   */
  protected exportBinding(): ExportSink | null {
    return this.env.EXPORT ?? null;
  }

  /**
   * The settings the export's residency rule reads (export.ts
   * `exportRefusal`): `JURISDICTION` and `EXPORT_LEAVES_JURISDICTION`.
   * A method so that a test can set them; workerd has no jurisdictions.
   */
  protected exportResidency(): {
    readonly jurisdiction: unknown;
    readonly acknowledged: unknown;
  } {
    return {
      jurisdiction: this.env.JURISDICTION,
      acknowledged: this.env.EXPORT_LEAVES_JURISDICTION,
    };
  }

  /**
   * The export binding when the export may run: configured, and allowed
   * by the residency rule. Logs a refusal once per instance.
   */
  protected override exportSink(): ExportSink | null {
    const binding = this.exportBinding();
    if (binding === null) {
      return null;
    }
    const { jurisdiction, acknowledged } = this.exportResidency();
    const refusal = exportRefusal(jurisdiction, acknowledged);
    if (refusal !== null) {
      if (!this.exportRefusalLogged) {
        this.exportRefusalLogged = true;
        if (refusal === "misconfigured") {
          log("error", "export refused: the JURISDICTION setting is invalid", {
            shard: this.shardName(),
          });
        } else {
          log(
            "error",
            "export refused: a jurisdiction is set and EXPORT_LEAVES_JURISDICTION does not repeat it",
            { shard: this.shardName() },
          );
        }
      }
      return null;
    }
    return binding;
  }

  /**
   * Turns the export on when the binding is there and off when it is not,
   * so that the log is kept for it only while it runs. Run before the log
   * is shipped, so that turned on, the export starts with the records R2
   * does not have yet.
   */
  private syncExportActive(): void {
    const wanted = this.exportSink() !== null;
    const wasActive = readExportState(this.sql).active;
    if (!wanted) {
      if (wasActive) {
        this.ctx.storage.transactionSync(() => {
          setExportActive(this.sql, false);
          truncateLog(this.sql);
        });
        log("info", "export to the pipeline stream turned off", {
          shard: this.shardName(),
        });
      }
      return;
    }
    if (!wasActive) {
      setExportActive(this.sql, true);
      const fromLsn: number = readExportState(this.sql).exportedLsn + 1;
      log("info", "export to the pipeline stream turned on", {
        shard: this.shardName(),
        fromLsn,
      });
    }
  }

  /**
   * The export's bounds: the backlog a failing stream may leave in the
   * log, and the work of one run (export.ts). A method so that a test can
   * make them small.
   */
  protected exportLimits(): {
    readonly backlogRecords: number;
    readonly backlogBytes: number;
    readonly recordsPerRun: number;
    readonly batchesPerRun: number;
  } {
    return {
      backlogRecords: EXPORT_BACKLOG_MAX_RECORDS,
      backlogBytes: EXPORT_BACKLOG_MAX_BYTES,
      recordsPerRun: EXPORT_RECORDS_PER_ALARM,
      batchesPerRun: EXPORT_MAX_BATCHES_PER_ALARM,
    };
  }

  /**
   * The bytes of the export's backlog (export.ts logBytesBetween), up to
   * just past `limit`. Adds the records shipped since the last count to
   * a running total, so a failing stream's backlog is read once, not on
   * every run.
   */
  private exportBacklogBytes(limit: number): number {
    const { exportedLsn } = readExportState(this.sql);
    const shipped = readBackupState(this.sql).shippedLsn;
    let counted = this.exportBytesCounted;
    if (
      counted === null ||
      counted.exportedLsn !== exportedLsn ||
      counted.countedTo > shipped
    ) {
      counted = { exportedLsn, countedTo: exportedLsn, bytes: 0 };
    }
    if (shipped > counted.countedTo && counted.bytes <= limit) {
      counted = {
        exportedLsn,
        countedTo: shipped,
        bytes:
          counted.bytes +
          logBytesBetween(
            this.sql,
            counted.countedTo,
            shipped,
            limit - counted.bytes,
          ),
      };
    }
    this.exportBytesCounted = counted;
    return counted.bytes;
  }

  /**
   * Sends committed changes to the export stream, up to a budget per run
   * (twice what a run ships, export.ts EXPORT_RECORDS_PER_ALARM); one that
   * stops at its budget with records left has the alarm come back at once
   * (exportBehind). A failed send waits before the next try, doubling up
   * to EXPORT_RETRY_MAX_MS; the records stay in the log meanwhile, and
   * only while the stream fails like that is the backlog capped.
   */
  private async exportChanges(): Promise<void> {
    this.exportBehind = false;
    const sink = this.exportSink();
    if (sink === null || !readExportState(this.sql).active) {
      return;
    }
    const limits = this.exportLimits();
    // Only for a stream whose last send failed: a stream that takes every
    // send keeps up with shipping and is never skipped for.
    if (this.exportRetryAt > 0) {
      const bytes = this.exportBacklogBytes(limits.backlogBytes);
      const skipped = this.ctx.storage.transactionSync(() => {
        const gap = capExportBacklog(
          this.sql,
          limits.backlogRecords,
          bytes,
          limits.backlogBytes,
        );
        if (gap !== null) {
          truncateLog(this.sql);
        }
        return gap;
      });
      if (skipped !== null) {
        const fromLsn: number = skipped.fromLsn;
        const toLsn: number = skipped.toLsn;
        // The R2 log segments of the range still hold every record.
        log("error", "export backlog too large: change records skipped", {
          shard: this.shardName(),
          fromLsn,
          toLsn,
        });
        recordExport(this.env.METRICS, "skipped", toLsn - fromLsn + 1);
      }
    }
    const now = Date.now();
    if (now < this.exportRetryAt) {
      return;
    }
    let changes = 0;
    let caughtUp = false;
    for (let batch = 0; batch < limits.batchesPerRun; batch++) {
      if (changes >= limits.recordsPerRun) {
        break;
      }
      let report: ExportBatchReport;
      try {
        // semguard: -typescript/no-await-in-loop -- export batches go in order: each starts at the cursor the previous one stored
        report = await exportBatch(this.sql, sink, this.shardName(), (step) =>
          this.ctx.storage.transactionSync(step),
        );
      } catch (error) {
        this.exportRetryAt = Date.now() + this.exportRetryDelay;
        this.exportRetryDelay = Math.min(
          this.exportRetryDelay * 2,
          EXPORT_RETRY_MAX_MS,
        );
        recordExport(this.env.METRICS, "failed", 0);
        throw error;
      }
      if (report.gap !== null) {
        const fromLsn: number = report.gap.fromLsn;
        const toLsn: number = report.gap.toLsn;
        log("error", "export found change records missing from the log", {
          shard: this.shardName(),
          fromLsn,
          toLsn,
        });
      }
      if (report.changes === 0 && report.sent === 0) {
        caughtUp = true;
        break;
      }
      changes += report.changes;
      if (report.sent > 0) {
        recordExport(this.env.METRICS, "sent", report.sent);
      }
    }
    this.exportRetryAt = 0;
    this.exportRetryDelay = EXPORT_RETRY_MIN_MS;
    this.exportBytesCounted = null;
    this.exportBehind = !caughtUp && hasExportPending(this.sql);
  }
}
