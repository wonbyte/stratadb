/**
 * Carves: the source's side of moving the keys under a placement's prefix
 * out of one slot (docs/architecture.md, "Tenant placement").
 *
 * A placement's keys are spread over every slot, among other keys, so
 * they cannot move by moving slots. A carve moves them with the slot-move
 * machinery (slot-moves.ts, slot-data.ts) narrowed to their key range:
 * the same move id and fence on every call, the same tracking triggers,
 * the same live pass, freeze, frozen pass of the rows that changed, and
 * commit in the Directory before the target serves. What differs is on
 * the source: the slot stays `owned` for every other key, and the
 * placed keys alone go through a restriction (slots/ownership.ts):
 *
 *   (none)     ->  tracking   copied live, still served here
 *   tracking   ->  exporting  frozen: refused with slot_migrating, and
 *                             refused by storage itself (the guard
 *                             triggers, slot-data.ts)
 *   exporting  ->  released   the placement's shard serves them; their
 *                             rows here are purged; refused (stale_map)
 *   tracking or exporting -> (none)   aborted: served here again
 *
 * The target is an ordinary import (beginScopedImport, importSlotPage,
 * activateSlot, abortSlotImport) into a shard that holds the slot only
 * for the placement's prefix (restriction `only`).
 *
 * At most one move touches a slot at a time (the Directory runs a
 * placement's moves and a rebalance's never together), so the slot's one
 * `slot_moves` record is the carve's while it runs.
 *
 * There must never be an `await` in this module.
 */

import { DomainError } from "../core/errors";
import { requireNoParts } from "../kv/txn";
import {
  deleteRestriction,
  findSlot,
  writeRestriction,
  type SlotRestriction,
} from "../slots/ownership";
import {
  dropCarveGuardsWhenUnused,
  ensureCarveGuards,
  exportDeltaPage,
  exportSlotPage,
  purgeRange,
  rangeOf,
  type SlotCursor,
  type SlotPage,
} from "./slot-data";
import {
  beginTracking,
  endTracking,
  findSlotMove,
  markAborted,
  recordFence,
  requireFresh,
  requireMove,
} from "./slot-moves";

/** The prefix is a client's key range: never in an error (G1). */
function conflict(slot: number, action: string, state: string) {
  return new DomainError(
    "slot_state_conflict",
    `cannot ${action} the carve of slot ${slot} in state ${state}`,
  );
}

/** The carve of `prefix` in `slot`, or null. */
function findCarve(
  sql: SqlStorage,
  slot: number,
  prefix: string,
): SlotRestriction | null {
  return (
    findSlot(sql, slot)?.restrictions?.find(
      (restriction) =>
        restriction.kind === "carved" && restriction.prefix === prefix,
    ) ?? null
  );
}

/** Asserts that a placement's prefix is fit to carve. */
export function validateCarvePrefix(prefix: unknown): string {
  if (
    typeof prefix !== "string" ||
    prefix.length === 0 ||
    prefix.includes("{") ||
    prefix.includes("}")
  ) {
    throw new DomainError("invalid_request", "a malformed placement prefix");
  }
  return prefix;
}

/**
 * Source, before the live copy: start tracking the slot and mark the
 * prefix's keys as leaving. They are still served. Idempotent for one
 * move.
 * @throws DomainError `slot_state_conflict` unless the slot is owned
 *   whole here (not a placement's shard) and the carve is not further on.
 */
export function beginCarve(
  sql: SqlStorage,
  slot: number,
  prefix: string,
  moveId: string,
  fence: number,
): void {
  requireFresh(sql, slot, moveId, fence);
  const record = findSlot(sql, slot);
  if (record?.state !== "owned") {
    throw conflict(slot, "begin", record?.state ?? "none");
  }
  if (
    (record.restrictions ?? []).some(
      (restriction) => restriction.kind === "only",
    )
  ) {
    throw conflict(slot, "begin", "placed");
  }
  const carve = findCarve(sql, slot, prefix);
  if (carve !== null && carve.state !== "tracking") {
    throw conflict(slot, "begin", carve.state);
  }
  beginTracking(sql, slot, moveId, fence);
  writeRestriction(sql, { slot, prefix, kind: "carved", state: "tracking" });
  recordFence(sql, slot, fence);
}

/**
 * Source: freeze the prefix's keys so that the last of their changes can
 * be copied, and make the guard triggers. Idempotent once frozen.
 * @throws DomainError `slot_state_conflict` unless the carve is tracking
 *   for this move, or while a multi-slot transaction holds a part in the
 *   slot (retried by the Directory).
 */
export function freezeCarve(
  sql: SqlStorage,
  slot: number,
  prefix: string,
  moveId: string,
  fence: number,
): void {
  requireFresh(sql, slot, moveId, fence);
  requireMove(sql, slot, moveId);
  const carve = findCarve(sql, slot, prefix);
  if (carve?.state === "exporting") {
    recordFence(sql, slot, fence);
    return;
  }
  if (
    carve?.state !== "tracking" ||
    findSlotMove(sql, slot)?.tracking !== true
  ) {
    throw conflict(slot, "freeze", carve?.state ?? "none");
  }
  requireNoParts(sql, slot);
  const frozen: SlotRestriction = {
    slot,
    prefix,
    kind: "carved",
    state: "exporting",
  };
  writeRestriction(sql, frozen);
  ensureCarveGuards(sql, [frozen]);
  recordFence(sql, slot, fence);
}

/** Source: one page of the live pass (tracking) or of a frozen re-copy. */
export function exportCarvePage(
  sql: SqlStorage,
  slot: number,
  prefix: string,
  cursor: SlotCursor,
  moveId: string,
  fence: number,
): SlotPage {
  requireFresh(sql, slot, moveId, fence);
  requireMove(sql, slot, moveId);
  const carve = findCarve(sql, slot, prefix);
  if (
    (carve?.state !== "tracking" && carve?.state !== "exporting") ||
    findSlot(sql, slot)?.state !== "owned"
  ) {
    throw conflict(slot, "export a page of", carve?.state ?? "none");
  }
  return exportSlotPage(sql, slot, cursor, rangeOf(prefix));
}

/** Source: one page of the frozen pass (the prefix's changed rows). */
export function exportCarveDelta(
  sql: SqlStorage,
  slot: number,
  prefix: string,
  cursor: SlotCursor,
  moveId: string,
  fence: number,
): SlotPage {
  requireFresh(sql, slot, moveId, fence);
  const carve = findCarve(sql, slot, prefix);
  const record = findSlotMove(sql, slot);
  if (
    carve?.state !== "exporting" ||
    record?.moveId !== moveId ||
    !record.tracking
  ) {
    throw conflict(slot, "export the changes of", carve?.state ?? "none");
  }
  return exportDeltaPage(sql, slot, cursor, rangeOf(prefix));
}

/**
 * Source: the placement's shard serves the prefix's keys of the slot
 * now (the Directory committed). Marks them given up and deletes their
 * rows in one transaction. Idempotent once released.
 * @throws DomainError `slot_state_conflict` unless frozen for this move.
 */
export function releaseCarve(
  sql: SqlStorage,
  slot: number,
  prefix: string,
  moveId: string,
  fence: number,
): void {
  requireFresh(sql, slot, moveId, fence);
  requireMove(sql, slot, moveId);
  const carve = findCarve(sql, slot, prefix);
  if (carve?.state === "released") {
    recordFence(sql, slot, fence);
    return;
  }
  if (carve?.state !== "exporting") {
    throw conflict(slot, "release", carve?.state ?? "none");
  }
  writeRestriction(sql, { slot, prefix, kind: "carved", state: "released" });
  // Tracking off first, so the purge is not recorded as changes.
  endTracking(sql, slot);
  purgeRange(sql, slot, rangeOf(prefix));
  recordFence(sql, slot, fence);
}

/**
 * Source: an operator aborted the placement's migration before this
 * slot's carve committed. Serves the prefix's keys again, stops tracking
 * and leaves the move's tombstone, so that a late call of it is refused.
 * A call naming another, newer move changes nothing. Idempotent.
 * @throws DomainError `slot_state_conflict` for a carve already released
 *   (committed: it finishes instead).
 */
export function abortCarve(
  sql: SqlStorage,
  slot: number,
  prefix: string,
  moveId: string,
  fence: number,
): void {
  requireFresh(sql, slot, moveId, fence);
  const record = findSlotMove(sql, slot);
  if (record !== null && record.moveId !== moveId && record.fence >= fence) {
    return;
  }
  const carve = findCarve(sql, slot, prefix);
  if (carve?.state === "released") {
    throw conflict(slot, "abort", carve.state);
  }
  if (carve !== null) {
    deleteRestriction(sql, slot, prefix);
    dropCarveGuardsWhenUnused(sql);
  }
  if (record?.moveId === moveId && record.tracking) {
    endTracking(sql, slot);
  }
  markAborted(sql, slot, moveId, "source", fence);
  recordFence(sql, slot, fence);
}
