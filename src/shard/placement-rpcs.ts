/**
 * The Shard's placement RPCs: one class of its chain (see shard.ts). The
 * source's steps of a carve (placement-carve.ts) and the target's start
 * of an import that holds a slot for one placement's prefix only; the
 * rest of a placement's move is the slot move's own RPCs (slot-rpcs.ts).
 * Called only by the Directory (src/directory/placements.ts). Every
 * method is idempotent, takes the move's id and fence, and is refused
 * when older than the newest call the slot accepted.
 */

import { capture, type Result } from "../core/errors";
import {
  beginImport,
  listRestrictions,
  writeRestriction,
  type SlotRestriction,
} from "../slots/ownership";
import {
  abortCarve,
  beginCarve,
  exportCarveDelta,
  exportCarvePage,
  freezeCarve,
  releaseCarve,
  validateCarvePrefix,
} from "./placement-carve";
import {
  ensureCarveGuards,
  purgeSlot,
  type SlotCursor,
  type SlotPage,
} from "./slot-data";
import {
  claimForImport,
  findSlotMove,
  recordFence,
  requireFresh,
  requireNewerMove,
} from "./slot-moves";
import { ShardSlots } from "./slot-rpcs";

/** Placement steps of this shard's slots. See the module comment. */
export abstract class ShardPlacement extends ShardSlots {
  /** Source: start a carve of `prefix` out of `slot` (still served). */
  beginCarve(
    slot: number,
    prefix: string,
    moveId: string,
    fence: number,
  ): Result<void> {
    return capture(() =>
      this.write(() =>
        beginCarve(this.sql, slot, validateCarvePrefix(prefix), moveId, fence),
      ),
    );
  }

  /** Source: freeze the carve's keys. */
  freezeCarve(
    slot: number,
    prefix: string,
    moveId: string,
    fence: number,
  ): Result<void> {
    return capture(() =>
      this.write(() =>
        freezeCarve(this.sql, slot, validateCarvePrefix(prefix), moveId, fence),
      ),
    );
  }

  /** Source: one page of the carve's live pass. */
  exportCarvePage(
    slot: number,
    prefix: string,
    cursor: SlotCursor,
    moveId: string,
    fence: number,
  ): Result<SlotPage> {
    return capture(() =>
      exportCarvePage(
        this.sql,
        slot,
        validateCarvePrefix(prefix),
        cursor,
        moveId,
        fence,
      ),
    );
  }

  /** Source: one page of the carve's frozen pass. */
  exportCarveDelta(
    slot: number,
    prefix: string,
    cursor: SlotCursor,
    moveId: string,
    fence: number,
  ): Result<SlotPage> {
    return capture(() =>
      exportCarveDelta(
        this.sql,
        slot,
        validateCarvePrefix(prefix),
        cursor,
        moveId,
        fence,
      ),
    );
  }

  /** Source: give the carve's keys up and purge them. */
  releaseCarve(
    slot: number,
    prefix: string,
    moveId: string,
    fence: number,
  ): Result<void> {
    return capture(() =>
      this.write(() =>
        releaseCarve(
          this.sql,
          slot,
          validateCarvePrefix(prefix),
          moveId,
          fence,
        ),
      ),
    );
  }

  /** Source: the carve was aborted before it committed; serve again. */
  abortCarve(
    slot: number,
    prefix: string,
    moveId: string,
    fence: number,
  ): Result<void> {
    return capture(() =>
      this.write(() =>
        abortCarve(this.sql, slot, validateCarvePrefix(prefix), moveId, fence),
      ),
    );
  }

  /**
   * Target: get ready to receive the keys under `prefix` of `slot`, to
   * hold the slot for that prefix only. As beginSlotImport, and in the
   * same transaction the restriction that refuses every other key.
   */
  beginScopedImport(
    slot: number,
    prefix: string,
    moveId: string,
    fence: number,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        const placed = validateCarvePrefix(prefix);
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
        const only: SlotRestriction = {
          slot,
          prefix: placed,
          kind: "only",
          state: "owned",
        };
        writeRestriction(this.sql, only);
        ensureCarveGuards(this.sql, [only]);
        claimForImport(this.sql, slot, moveId, fence);
        recordFence(this.sql, slot, fence);
      }),
    );
  }

  /** This shard's placement restrictions. For operators and tests. */
  listRestrictions(): SlotRestriction[] {
    return listRestrictions(this.sql);
  }
}
