/**
 * The Shard's promotion RPCs: one class of its chain (see shard.ts).
 */

import { recordPushMarker, startPromotedPush } from "../backup/push";
import { rebuildSearchIndex } from "../backup/search-index";
import { currentLsn, readBackupState } from "../backup/changelog";
import { capture, type Result } from "../core/errors";
import {
  recordMarker,
  startPromotedExport,
  type ExportSink,
} from "../backup/export";
import { markRestoredHolds } from "../ledger/holds";
import { blobIdInUse, readSlotMeta, trashOrphans } from "../kv/kv";
import { markRestoredKvParts, requireNoParts } from "../kv/txn";
import { blobObjectId } from "../kv/large-values";
import { errorFields, log } from "../core/log";
import {
  adoptSlots,
  COPY_TAKEOVER_MS,
  fenceSlots,
  matchesPlan,
  forgetEnded,
  hasEnded,
  isStaleEnd,
  purgeFencedSlot,
  recordEnded,
  requireNotEnded,
  slotSequences,
  staleCopyRefusal,
  unfenceSlots,
  type PromotionPlan,
} from "./promotion";
import { withRetry } from "../core/retry";
import { directoryStub, shardStub } from "../cluster/residency";
import { ShardBackup } from "./backup-rpcs";

/** Promotions of promoted copies followed when asking who needs a value. */
const MAX_BLOB_HEIR_DEPTH = 4;

/** A promotion step this copy refuses. */
function refuse(reason: string): Result<void> {
  return { ok: false, error: { code: "promotion_refused", reason } };
}

/**
 * The old shard's and the restored copy's steps of a promotion, and the
 * questions about large values that the heirs of a promotion and the
 * orphan sweep ask. One class of the Shard's chain (see shard.ts).
 */
export abstract class ShardPromotion extends ShardBackup {
  /**
   * The export binding when the export may run (shard.ts): a promoted copy
   * starts its export, and a superseded source marks its stream, only
   * then.
   */
  protected abstract exportSink(): ExportSink | null;

  // Promotion of a restored copy. Driven by the Directory; see
  // promotion.ts. Every method is idempotent.

  /**
   * Old shard: stop serving `slots`, keeping their rows, and report every
   * slot's commit sequence as it stands once nothing more can be written.
   * Refused (`promotion_refused`) for a promotion that is over here (see
   * promotion.ts ended_promotions); a caller that names none (one deployed
   * before the id was sent) is not checked.
   */
  fenceForPromotion(
    slots: readonly number[],
    mapVersion: number,
    heirs: readonly string[] = [],
    promotionId?: string,
  ): Result<Record<number, number>> {
    return capture(() =>
      this.write(() => {
        if (promotionId !== undefined) {
          requireNotEnded(this.sql, promotionId);
        }
        for (const slot of slots) {
          requireNoParts(this.sql, slot);
        }
        fenceSlots(this.sql, slots, mapVersion);
        // The copies taking over may still refer to large values this
        // shard collected after their restore point. Each deletion still
        // happens on schedule, but only once no heir refers to the value
        // (see sweepExpired).
        for (const heir of heirs) {
          this.sql.exec(
            "INSERT INTO blob_heirs (shard) VALUES (?) ON CONFLICT DO NOTHING",
            heir,
          );
        }
        return slotSequences(this.sql);
      }),
    );
  }

  /**
   * Which of these large values this shard still needs: referenced by a
   * version it keeps, waiting out its own grace period, or needed by a
   * shard it handed its slots to in a promotion (asked in turn, `depth`
   * hops at most).
   */
  async blobsInUse(
    blobs: readonly string[],
    depth = MAX_BLOB_HEIR_DEPTH,
  ): Promise<string[]> {
    const used = new Set(
      await this.objectsInUse(blobs.map(blobObjectId), depth),
    );
    return blobs.filter((blob) => used.has(blobObjectId(blob)));
  }

  /** {@link blobsInUse} by object id (`blobs/<id>`), for orphan-sweep.ts. */
  async objectsInUse(
    ids: readonly string[],
    depth = MAX_BLOB_HEIR_DEPTH,
  ): Promise<string[]> {
    const used = new Set(ids.filter((id) => blobIdInUse(this.sql, id)));
    const rest = ids.filter((id) => !used.has(id));
    if (rest.length > 0) {
      const heirs = this.blobHeirs();
      if (heirs.length > 0) {
        if (depth <= 0) {
          // Fail closed: past the heir depth limit we cannot prove the
          // remaining objects are unused, so treat them all as in use.
          return [...ids];
        }
        const answers = await Promise.all(
          heirs.map((heir): Promise<string[]> =>
            withRetry(() =>
              shardStub(this.env, heir).objectsInUse(rest, depth - 1),
            ),
          ),
        );
        answers.flat().forEach((id) => used.add(id));
      }
    }
    return ids.filter((id) => used.has(id));
  }

  /** Trashes objects the orphan sweep found unused: kv.ts trashOrphans. */
  async trashOrphans(blobs: readonly string[]): Promise<Result<string[]>> {
    const result = capture(() =>
      this.ctx.storage.transactionSync(() =>
        trashOrphans(this.sql, blobs, Date.now()),
      ),
    );
    await this.scheduleAlarm();
    return result;
  }

  protected blobHeirs(): string[] {
    return this.sql
      .exec<{ shard: string }>("SELECT shard FROM blob_heirs")
      .toArray()
      .map((row) => row.shard);
  }

  /**
   * Old shard, when a promotion is abandoned before any copy took over:
   * serve the slots it fenced again (see promotion.ts unfenceSlots), and
   * forget the copies as heirs of its large values. Records the promotion
   * as ended, so that a fence of it arriving later is refused; a repeat
   * of this call, which may land at any later time, does nothing.
   */
  unfenceAfterPromotion(
    slots: readonly number[],
    mapVersion: number,
    copies: readonly string[],
    promotionId?: string,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        if (promotionId !== undefined) {
          if (hasEnded(this.sql, promotionId)) {
            return;
          }
          recordEnded(this.sql, promotionId, Date.now());
        }
        unfenceSlots(this.sql, slots, mapVersion);
        for (const copy of copies) {
          this.sql.exec("DELETE FROM blob_heirs WHERE shard = ?", copy);
        }
      }),
    );
  }

  /**
   * Old shard, once the copy serves: delete the rows of a slot it gave up.
   * Records the promotion (when named) as ended: a late fence of it finds
   * nothing to do.
   *
   * `superseded` (absent from a Directory from before it) names the copy
   * restored from this shard and its restore point: the records this
   * shard exported of the slot (of every slot, for a cluster promotion,
   * once) after that point are history the promotion discarded, and the
   * export stream gets a `superseded` marker saying so (export.ts
   * PromotionMarkerRecord), at an LSN past every one of them: the slot
   * was fenced before.
   */
  purgeAfterPromotion(
    slot: number,
    promotionId?: string,
    superseded?: {
      readonly copy: string;
      readonly restoredLsn: number;
      readonly everySlot: boolean;
    },
  ): Result<{ readonly branchesDropped: number }> {
    return capture(() =>
      this.write(() => {
        const first =
          promotionId !== undefined && !hasEnded(this.sql, promotionId);
        // Whether the slot's key-value rows are still here. A purge sent
        // again (a retry whose first attempt landed, a Directory that
        // resumed its purge after a restart) finds them gone, and the
        // slot's sequence read as 0: its push marker was recorded the
        // first time, and another would tell consumers maxSeq 0, below
        // versions the promotion discarded. A slot that never had a
        // key-value write here has no versions to supersede. (The export's
        // marker carries no sequence: one sent again repeats the same.)
        const held =
          this.sql.exec("SELECT 1 FROM kv_slots WHERE slot = ?", slot).toArray()
            .length > 0;
        if (promotionId !== undefined && superseded !== undefined && held) {
          // The change push's marker, one per slot (push.ts): the slot's
          // last commit sequence here bounds the versions the promotion
          // discarded, which the copy's own versions are all above (I20).
          recordPushMarker(
            this.sql,
            {
              type: "superseded",
              promotion: promotionId,
              copy: superseded.copy,
              restoredLsn: superseded.restoredLsn,
              slot,
              maxSeq: readSlotMeta(this.sql, slot).seq,
            },
            Date.now(),
          );
        }
        const branchesDropped: number = purgeFencedSlot(this.sql, slot);
        if (branchesDropped > 0) {
          // Not backed up, so not on the copy (kv/branches.ts): their
          // clients get branch_not_found and start again.
          log("warn", "live branches dropped by a promotion", {
            shard: this.shardName(),
            slot,
            branchesDropped,
          });
        }
        if (promotionId !== undefined) {
          if (superseded !== undefined && (first || !superseded.everySlot)) {
            recordMarker(
              this.sql,
              {
                tbl: "superseded",
                promotion: promotionId,
                source: this.shardName(),
                copy: superseded.copy,
                restored_lsn: superseded.restoredLsn,
                slot: superseded.everySlot ? null : slot,
              },
              Date.now(),
            );
          }
          recordEnded(this.sql, promotionId, Date.now());
        }
        return { branchesDropped };
      }),
    );
  }

  /**
   * Copy, when the Directory abandons a promotion: from now on refuse to
   * take over in it (see promotion.ts ended_promotions). `round` is the
   * Directory's abandonment round (absent from a Directory from before
   * rounds): an end of a round this copy has seen reopened is a late
   * retry, and records nothing. Nor does an end reaching a shard that is
   * no restored copy (one discarded, which forgot what it reopened): it
   * cannot take over, and once restored again it asks the Directory
   * first, which refuses while the promotion is being abandoned.
   * @returns whether this copy took over in it already, in which case the
   *   promotion cannot be abandoned and nothing is recorded.
   */
  endPromotion(promotionId: string, round?: number): boolean {
    return this.ctx.storage.transactionSync(() => {
      if (this.hasPromotion(promotionId)) {
        return true;
      }
      const copy = readBackupState(this.sql).restoredFrom !== null;
      if (copy && !isStaleEnd(this.sql, promotionId, round)) {
        recordEnded(this.sql, promotionId, Date.now());
      }
      return false;
    });
  }

  /**
   * Copy, when the Directory calls off abandoning a promotion because
   * another copy took over first: undo {@link endPromotion} of `round`
   * and every earlier one, so that this copy can take over too.
   * Idempotent; does nothing on a copy that took over (endPromotion
   * recorded nothing there).
   */
  reopenPromotion(promotionId: string, round?: number): void {
    this.ctx.storage.transactionSync(() => {
      if (!this.hasPromotion(promotionId)) {
        forgetEnded(this.sql, promotionId, round, Date.now());
      }
    });
  }

  /** Whether this shard took over in the promotion `promotionId`. */
  hasPromotion(promotionId: string): boolean {
    return (
      this.sql
        .exec("SELECT 1 FROM promotions WHERE promotion_id = ?", promotionId)
        .toArray().length > 0
    );
  }

  /**
   * Restored copy: take over `plan.slots` and become a live shard. From
   * here on it logs its changes and backs up to R2 under its own name, so
   * a snapshot of everything it holds is written straight away (if that
   * fails, the alarm takes one on its next run). Its alarm also starts
   * settling the holds it restored, by asking their coordinators.
   */
  async promoteCopy(plan: PromotionPlan): Promise<Result<void>> {
    const isDone = (): boolean => this.hasPromotion(plan.promotionId);
    const refusal = (): Result<void> | null => {
      const state = readBackupState(this.sql);
      if (state.restoredFrom === null || state.restoredLsn === null) {
        return refuse(
          `shard ${this.shardName()} is not a finished restored copy`,
        );
      }
      if (this.restoring) {
        return refuse(`shard ${this.shardName()} is being restored`);
      }
      if (!matchesPlan(state, plan)) {
        // Discarded and restored again since the plan was made: not the
        // copy the operator checked and asked to promote.
        return refuse(
          `shard ${this.shardName()} is no longer the restored copy the promotion was planned for`,
        );
      }
      // Too old: large values it refers to may be gone from R2. The
      // Directory checks the same before any copy takes over
      // (checkCopies), so that a refusal here abandons the promotion.
      const stale = staleCopyRefusal(
        this.shardName(),
        state,
        Date.now(),
        COPY_TAKEOVER_MS,
      );
      if (stale !== null) {
        return refuse(stale);
      }
      return null;
    };
    if (!isDone()) {
      const early = refusal();
      if (early !== null) {
        return early;
      }
      // Only for the promotion the Directory has in progress for this
      // copy: a late call of an abandoned one (delayed, or from a run
      // that read the promotion before it was abandoned) must not take
      // over a copy that was restored again meanwhile.
      const current = await withRetry(() =>
        directoryStub(this.env).promotionOf(this.shardName(), "take over"),
      );
      if (current !== plan.promotionId) {
        return refuse(
          `promotion ${plan.promotionId} is not the one in progress for shard ${this.shardName()}`,
        );
      }
    }
    // Re-read: the await let other calls in.
    if (!isDone()) {
      const late = refusal();
      if (late !== null) {
        return late;
      }
      const exporting = this.exportSink() !== null;
      const adopted = capture(() =>
        this.ctx.storage.transactionSync(() => {
          // Abandoned meanwhile: endPromotion reached this copy first.
          requireNotEnded(this.sql, plan.promotionId);
          const { restoredFrom, restoredLsn } = readBackupState(this.sql);
          const before = currentLsn(this.sql);
          // What the copy's log holds now: the changes a cluster restore
          // made settling it (backup-rpcs.ts onRestoredCopy). Data the
          // copy has and its source never exported.
          const settled =
            this.sql
              .exec<{
                lsn: number | null;
              }>("SELECT MIN(lsn) AS lsn FROM changelog")
              .one().lsn ?? before + 1;
          adoptSlots(this.sql, plan);
          // A late abort message must not drop a hold it restored: on the
          // shard as it was, a later attempt may have committed its leg.
          // The in-doubt check settles those (holds.ts abortLeg).
          markRestoredHolds(this.sql);
          // The same for prepared key-value parts: a later attempt may have
          // committed there (kv/txn.ts abortKvPart).
          markRestoredKvParts(this.sql);
          // Its own history starts here; the snapshot below covers all of
          // it, so the records of this very transaction need not ship, nor
          // be exported. The settling's records need not ship either, but
          // are kept for the export, which starts with them (export.ts
          // startPromotedExport); without the export they go too.
          this.sql.exec(
            "DELETE FROM changelog WHERE lsn > ?",
            exporting ? before : 0,
          );
          this.sql.exec(
            `UPDATE backup_state
             SET shipped_lsn = ?, snapshot_lsn = 0, snapshot_at = 0,
                 restored_from = NULL, restored_lsn = NULL, restore_done = 0,
                 restored_replaced_at = NULL`,
            currentLsn(this.sql),
          );
          startPromotedExport(this.sql, settled - 1, before + 1, exporting);
          // The push starts after the promotion (the log before it is
          // gone), and the search index is derived again from the data.
          startPromotedPush(this.sql);
          rebuildSearchIndex(this.sql);
          if (restoredFrom !== null && restoredLsn !== null) {
            recordMarker(
              this.sql,
              {
                tbl: "promoted",
                promotion: plan.promotionId,
                source: restoredFrom,
                copy: this.shardName(),
                restored_lsn: restoredLsn,
                slot: null,
              },
              Date.now(),
            );
          }
          this.sql.exec(
            "INSERT INTO promotions (promotion_id, promoted_at) VALUES (?, ?)",
            plan.promotionId,
            Date.now(),
          );
        }),
      );
      if (!adopted.ok) {
        return adopted;
      }
      log("info", "restored copy promoted", {
        shard: this.shardName(),
        promotionId: plan.promotionId,
        slots: plan.slots.length,
      });
    }
    if (readBackupState(this.sql).snapshotLsn === 0 && !this.snapshotRunning) {
      try {
        await this.runSnapshot();
      } catch (error) {
        log("error", "first snapshot after promotion failed", {
          shard: this.shardName(),
          ...errorFields(error),
        });
        this.armShipping();
      }
    }
    await this.scheduleAlarm();
    return { ok: true, value: undefined };
  }
}
