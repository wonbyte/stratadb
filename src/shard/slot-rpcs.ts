/**
 * The Shard's slot RPCs: one class of its chain (see shard.ts).
 */

import { currentLsn } from "../backup/changelog";
import { capture, DomainError, type Result } from "../core/errors";
import { recordImport } from "../backup/export";
import { recordPushImport } from "../backup/push";
import { requireNoParts } from "../kv/txn";
import {
  beginTracking,
  claimForExport,
  claimForImport,
  endTracking,
  findSlotMove,
  isTrackedFor,
  markAborted,
  recordFence,
  requireFresh,
  requireMove,
  requireNewerMove,
  UNFENCED,
} from "./slot-moves";
import {
  exportDeltaPage,
  exportSlotPage,
  importSlotPage,
  purgeSlot,
  type SlotCursor,
  type SlotPage,
} from "./slot-data";
import {
  activateSlot,
  assignSlots,
  abortExport,
  abortImport,
  beginExport,
  beginImport,
  findSlot,
  listSlots,
  releaseSlot,
  requireState,
  type SlotRecord,
} from "../slots/ownership";
import { ShardBranches } from "./branch-rpcs";

/**
 * Ownership of this shard's slots, and the source's and the target's
 * steps of a slot move. One class of the Shard's chain (see shard.ts).
 */
export abstract class ShardSlots extends ShardBranches {
  // Slot ownership and migration. Called only by the Directory, which
  // drives the transitions in the order documented in slots/ownership.ts. Every
  // method is idempotent so the Directory can retry after any failure.
  // Each takes the move's id and fence (slot-moves.ts): a call older than
  // the newest the slot accepted is refused, so one that arrives late,
  // after the calls of later steps, changes nothing. `fence` is left out
  // only by a Directory that predates fences (UNFENCED).

  /** Bootstrap: take ownership of slots this shard has no record of. */
  assignSlots(slots: readonly number[], mapVersion: number): void {
    this.write(() => assignSlots(this.sql, slots, mapVersion));
  }

  /**
   * Source: start recording changes to `slot` so that it can be copied
   * while it still serves (see slot-moves.ts). Idempotent for one move.
   */
  beginSlotTracking(
    slot: number,
    moveId: string,
    fence = UNFENCED,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        requireFresh(this.sql, slot, moveId, fence);
        beginTracking(this.sql, slot, moveId, fence);
        recordFence(this.sql, slot, fence);
      }),
    );
  }

  /** Source: stop serving `slot` so that the rest can be copied. */
  beginSlotExport(
    slot: number,
    moveId: string,
    fence = UNFENCED,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        requireFresh(this.sql, slot, moveId, fence);
        claimForExport(this.sql, slot, moveId, fence);
        if (!this.slotIs(slot, "exporting")) {
          requireNoParts(this.sql, slot);
        }
        beginExport(this.sql, slot);
        recordFence(this.sql, slot, fence);
      }),
    );
  }

  /**
   * Source: read one page of the slot, either frozen or, during the live
   * pass, while it serves with tracking on for this move.
   */
  exportSlotPage(
    slot: number,
    cursor: SlotCursor,
    moveId: string,
    fence = UNFENCED,
  ): Result<SlotPage> {
    return capture(() => {
      requireFresh(this.sql, slot, moveId, fence);
      requireMove(this.sql, slot, moveId);
      if (!isTrackedFor(this.sql, slot, moveId)) {
        requireState(this.sql, slot, "exporting", "export a page of");
      }
      return exportSlotPage(this.sql, slot, cursor);
    });
  }

  /** Source: read one page of the frozen pass (rows changed while copying). */
  exportSlotDelta(
    slot: number,
    cursor: SlotCursor,
    moveId: string,
    fence = UNFENCED,
  ): Result<SlotPage> {
    return capture(() => {
      requireFresh(this.sql, slot, moveId, fence);
      requireState(this.sql, slot, "exporting", "export the changes of");
      const record = findSlotMove(this.sql, slot);
      if (record?.moveId !== moveId || !record.tracking) {
        throw new DomainError(
          "slot_state_conflict",
          `slot ${slot} has no changes recorded for move ${moveId}`,
        );
      }
      return exportDeltaPage(this.sql, slot, cursor);
    });
  }

  /**
   * Target: get ready to receive `slot`. Rows left behind by an earlier,
   * unfinished import of the same slot are cleared when the import starts
   * (not when it is retried), so a retry never discards copied pages. A
   * released slot, or one never held, opens only for a move newer than the
   * last that touched it; an import of an older move still open here is a
   * dead one (its move was aborted without this shard) and is replaced.
   */
  beginSlotImport(
    slot: number,
    moveId: string,
    fence = UNFENCED,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        requireFresh(this.sql, slot, moveId, fence);
        const record = findSlotMove(this.sql, slot);
        if (
          this.slotIs(slot, "importing") &&
          (record === null || record.moveId === moveId)
        ) {
          return;
        }
        requireNewerMove(this.sql, slot, moveId, fence);
        beginImport(this.sql, slot);
        purgeSlot(this.sql, slot);
        claimForImport(this.sql, slot, moveId, fence);
        recordFence(this.sql, slot, fence);
      }),
    );
  }

  /**
   * Target: store one page. Applying the same page twice is harmless. A
   * page of the live pass that arrives after the frozen pass began is
   * refused by its fence: it could put an older row over a newer one.
   */
  importSlotPage(
    slot: number,
    page: SlotPage,
    moveId: string,
    fence = UNFENCED,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        const before = currentLsn(this.sql);
        requireFresh(this.sql, slot, moveId, fence);
        requireState(this.sql, slot, "importing", "import a page into");
        requireMove(this.sql, slot, moveId);
        importSlotPage(this.sql, slot, page);
        recordFence(this.sql, slot, fence);
        // The page's rows were exported by the shard that committed them:
        // the export passes over them here (export.ts).
        recordImport(this.sql, before);
        // ...and so does the push (push.ts); the search index takes them
        // as it takes any change (search-index.ts).
        recordPushImport(this.sql, before);
      }),
    );
  }

  /**
   * Target: the copy is complete and the new map is committed; serve. Holds
   * that arrived with the slot need this shard's alarm to watch them.
   */
  async activateSlot(
    slot: number,
    mapVersion: number,
    moveId: string,
    fence = UNFENCED,
  ): Promise<Result<void>> {
    const result = capture(() =>
      this.write(() => {
        requireFresh(this.sql, slot, moveId, fence);
        requireMove(this.sql, slot, moveId);
        activateSlot(this.sql, slot, mapVersion);
        recordFence(this.sql, slot, fence);
      }),
    );
    await this.scheduleAlarm();
    return result;
  }

  /**
   * Source: the target owns the slot now. Marks it released and deletes its
   * rows in one transaction, so the shard never holds data for a slot it
   * has given up without knowing it.
   */
  releaseSlot(
    slot: number,
    mapVersion: number,
    moveId: string,
    fence = UNFENCED,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        requireFresh(this.sql, slot, moveId, fence);
        requireMove(this.sql, slot, moveId);
        if (releaseSlot(this.sql, slot, mapVersion)) {
          // Tracking off first, so the purge is not recorded as changes.
          endTracking(this.sql, slot);
          purgeSlot(this.sql, slot);
        }
        recordFence(this.sql, slot, fence);
      }),
    );
  }

  /**
   * Target: an operator aborted the move before it committed. Drops the
   * rows copied so far and forgets the slot, and leaves the move's
   * tombstone (slot-moves.ts) even where nothing had arrived, so a late
   * beginSlotImport of it is refused. An import of an older move still
   * open here is dropped too: the call is fresh, so that move is dead. A
   * slot this shard owns or exports is not its import to abort: a call
   * naming another move changes nothing there. Idempotent.
   */
  abortSlotImport(
    slot: number,
    moveId: string,
    fence = UNFENCED,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        requireFresh(this.sql, slot, moveId, fence);
        const record = findSlotMove(this.sql, slot);
        const ours =
          record === null || record.moveId === moveId || record.fence < fence;
        const state = findSlot(this.sql, slot)?.state;
        if (
          !ours ||
          (record !== null &&
            record.moveId !== moveId &&
            (state === "owned" || state === "exporting"))
        ) {
          return;
        }
        if (abortImport(this.sql, slot)) {
          purgeSlot(this.sql, slot);
        }
        markAborted(this.sql, slot, moveId, "target", fence);
        recordFence(this.sql, slot, fence);
      }),
    );
  }

  /**
   * Source: an operator aborted the move before it committed. Serves the
   * slot again (if it was frozen), stops recording changes and leaves the
   * move's tombstone, so a late beginSlotTracking or beginSlotExport of it
   * is refused. The Directory aborts the target first, or gives up on a
   * target that keeps failing (abortMove); either way the target can never
   * come to own the slot, since no activateSlot was ever sent for a move
   * that did not commit. Idempotent.
   */
  abortSlotExport(
    slot: number,
    moveId: string,
    fence = UNFENCED,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        requireFresh(this.sql, slot, moveId, fence);
        const record = findSlotMove(this.sql, slot);
        if (
          record !== null &&
          record.moveId !== moveId &&
          record.fence >= fence
        ) {
          return;
        }
        abortExport(this.sql, slot);
        endTracking(this.sql, slot);
        markAborted(this.sql, slot, moveId, "source", fence);
        recordFence(this.sql, slot, fence);
      }),
    );
  }

  /** Lists this shard's slot records. For audits, operators and tests. */
  listSlots(): SlotRecord[] {
    return listSlots(this.sql);
  }
}
