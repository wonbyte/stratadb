/**
 * Putting a restored copy into service in place of the shard it was
 * restored from: the shard-side halves of a promotion. The Directory drives
 * the steps (see directory.ts), in this order:
 *
 *   1. fence     the old shard gives up its slots (state `released`) but
 *                keeps their rows, so nothing is lost if a later step
 *                stops; it then reports each slot's commit sequence
 *   2. promote   the copy takes exactly those slots as `owned`, moves every
 *                slot's commit sequence past the old shard's, and becomes
 *                a live shard that logs, backs up and settles holds
 *   3. commit    the Directory points the slots at the copy in a new map
 *   4. purge     the old shard deletes the rows of the slots it gave up
 *
 * The old shard leaves `owned` before the copy enters it, so a key is never
 * writable on two shards, the same rule a slot move follows (slots.ts).
 *
 * A copy cannot be discarded while a promotion names it. Should one be
 * gone all the same before any copy took over (no longer a restored copy,
 * or restored again from another source or point than the plan says), the
 * Directory abandons the promotion: each old shard serves its fenced
 * slots again (unfenceSlots), with every row still there, and the map
 * never changes. Every copy is checked before the first takes over. The
 * old shard remembers the abandoned promotion's id and refuses a fence of
 * it that arrives later; a copy takes over only for the promotion the
 * Directory has in progress for it, and only as the restore it was
 * planned from.
 *
 * Why the commit sequences jump. A key's version is the slot's commit
 * sequence at the time of the write, and a version must never name two
 * different values: the read cache keeps values by (key, version) for good,
 * and clients hold versions as ETags. The copy's history is the old
 * shard's up to the restore point; after it, the old shard went on issuing
 * versions the copy has never seen. Starting the copy's sequences above
 * the old shard's last ones means no version is ever issued twice. The
 * snapshot floor moves up with them, so a read "as of" a sequence number
 * the old shard handed out is refused rather than answered from different
 * history.
 */

import { DomainError } from "./errors";
import { readSlotMeta, writeSlotMeta } from "./kv";
import { endTracking } from "./slot-moves";
import { purgeSlot } from "./slot-data";
import { findSlot, listSlots, type SlotRecord } from "./slots";

/** Per slot, the highest commit sequence a shard has issued. */
export type SlotSequences = Readonly<Record<number, number>>;

/**
 * Remembers the promotions a shard has gone through, so that a repeated
 * `promote` call is recognised and answered as done. Not logged or backed
 * up: it only has to outlive the Directory's retries.
 */
export const PROMOTION_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE promotions (
     promotion_id TEXT PRIMARY KEY,
     promoted_at INTEGER NOT NULL
   )`,
];

/**
 * The promotions this shard, as an old shard, saw abandoned. A fence of an
 * abandoned promotion that arrives after its unfence (delayed in the
 * network, or sent by a run of the Directory that read the promotion
 * before it was abandoned) would fence the slots again with nothing left
 * to unfence them; it is refused instead, as slot moves refuse a fenced
 * move id (slot-moves.ts). Not logged or backed up, like `promotions`.
 */
export const PROMOTION_TOMBSTONE_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE abandoned_promotions (
     promotion_id TEXT PRIMARY KEY,
     abandoned_at INTEGER NOT NULL
   )`,
];

/**
 * How long an abandoned promotion's id is remembered: far longer than any
 * message of it can be delayed.
 */
export const ABANDONED_PROMOTION_RETENTION_MS = 30 * 24 * 3_600_000;

/** Records that `promotionId` was abandoned, and forgets very old ones. */
export function recordAbandoned(
  sql: SqlStorage,
  promotionId: string,
  now: number,
): void {
  sql.exec(
    "DELETE FROM abandoned_promotions WHERE abandoned_at < ?",
    now - ABANDONED_PROMOTION_RETENTION_MS,
  );
  sql.exec(
    `INSERT INTO abandoned_promotions (promotion_id, abandoned_at)
     VALUES (?, ?) ON CONFLICT DO NOTHING`,
    promotionId,
    now,
  );
}

/**
 * @throws DomainError `promotion_refused` when `promotionId` was abandoned
 *   here: a late fence of it must change nothing.
 */
export function requireNotAbandoned(
  sql: SqlStorage,
  promotionId: string,
): void {
  const found = sql
    .exec(
      "SELECT 1 FROM abandoned_promotions WHERE promotion_id = ?",
      promotionId,
    )
    .toArray().length;
  if (found > 0) {
    throw new DomainError(
      "promotion_refused",
      `promotion ${promotionId} was abandoned; its fence is refused`,
    );
  }
}

function conflict(slot: number, action: string, record: SlotRecord | null) {
  return new DomainError(
    "slot_state_conflict",
    `cannot ${action} slot ${slot} in state ${record?.state ?? "absent"}`,
  );
}

/**
 * Old shard, step 1: stop serving `slots`, keeping their rows. Idempotent:
 * a slot already released stays so.
 * @throws DomainError `slot_state_conflict` for a slot that is being moved
 *   or was never held here.
 */
export function fenceSlots(
  sql: SqlStorage,
  slots: readonly number[],
  mapVersion: number,
): void {
  for (const slot of slots) {
    const record = findSlot(sql, slot);
    if (record?.state === "released") {
      continue;
    }
    if (record?.state !== "owned") {
      throw conflict(slot, "fence", record);
    }
    sql.exec(
      "UPDATE slots SET state = 'released', map_version = ? WHERE slot = ?",
      mapVersion,
      slot,
    );
  }
}

/**
 * Old shard, undoing step 1 when the promotion is abandoned before any
 * copy took over: serves `slots` again. Only slots this promotion fenced
 * (released at `mapVersion`, rows kept) are taken back; nothing was
 * written to them meanwhile. Idempotent.
 * @throws DomainError `slot_state_conflict` for a slot in any other state,
 *   which this shard does not own and that promotion did not fence.
 */
export function unfenceSlots(
  sql: SqlStorage,
  slots: readonly number[],
  mapVersion: number,
): void {
  for (const slot of slots) {
    const record = findSlot(sql, slot);
    if (record?.state === "owned") {
      continue;
    }
    if (record?.state !== "released" || record.mapVersion !== mapVersion) {
      throw conflict(slot, "unfence", record);
    }
    sql.exec(
      "UPDATE slots SET state = 'owned', map_version = ? WHERE slot = ?",
      mapVersion - 1,
      slot,
    );
  }
}

/** Every slot's commit sequence, for the slots that were ever written. */
export function slotSequences(sql: SqlStorage): Record<number, number> {
  const sequences: Record<number, number> = {};
  for (const row of sql
    .exec<{ slot: number; seq: number }>("SELECT slot, seq FROM kv_slots")
    .toArray()) {
    sequences[row.slot] = row.seq;
  }
  return sequences;
}

/**
 * Old shard, step 4: deletes the rows of one slot it gave up. One slot per
 * call keeps each transaction small. Idempotent; refused for a slot this
 * shard still serves.
 * @throws DomainError `slot_state_conflict` unless the slot is released.
 */
export function purgeFencedSlot(sql: SqlStorage, slot: number): void {
  const record = findSlot(sql, slot);
  if (record?.state !== "released") {
    throw conflict(slot, "purge", record);
  }
  endTracking(sql, slot);
  purgeSlot(sql, slot);
}

/** What a restored copy needs to take over. */
export interface PromotionPlan {
  readonly promotionId: string;
  /** The slots the old shard owned, which the copy now owns alone. */
  readonly slots: readonly number[];
  /** The old shard's commit sequences after it was fenced. */
  readonly sequences: SlotSequences;
  /** The map version that hands the slots to the copy. */
  readonly mapVersion: number;
  /**
   * The restore the plan was made from: the copy refuses unless it is
   * still that restore (it may have been discarded and restored again,
   * from another source or point, since). Absent from a plan made before
   * this check existed.
   */
  readonly restoredFrom?: string;
  readonly restoredLsn?: number;
}

/**
 * Whether a restored copy is the restore a plan was made from. A plan
 * without the facts (made before they were recorded) matches any.
 */
export function matchesPlan(
  state: { restoredFrom: string | null; restoredLsn: number | null },
  plan: { restoredFrom?: string; restoredLsn?: number },
): boolean {
  return (
    state.restoredFrom !== null &&
    state.restoredLsn !== null &&
    (plan.restoredFrom === undefined ||
      plan.restoredFrom === state.restoredFrom) &&
    (plan.restoredLsn === undefined || plan.restoredLsn === state.restoredLsn)
  );
}

/**
 * Checks that a restored copy holds data for every slot in `slots`: it
 * must have been `owned` (or `exporting`, whose rows were still all there)
 * at the restore point. A slot that moved onto the old shard after the
 * restore point is not in the copy at all.
 * @throws DomainError `promotion_refused` naming the first missing slot.
 */
export function requireSlotsPresent(
  records: readonly SlotRecord[],
  slots: readonly number[],
): void {
  const states = new Map(records.map((record) => [record.slot, record.state]));
  const missing = slots.filter((slot) => {
    const state = states.get(slot);
    return state !== "owned" && state !== "exporting";
  });
  if (missing.length > 0) {
    throw new DomainError(
      "promotion_refused",
      `the copy has no data for ${missing.length} of the slots it would take over (first: slot ${missing[0]}, ${states.get(missing[0] ?? -1) ?? "absent"}); they moved onto the source after the restore point, so restore to a later point`,
    );
  }
}

/**
 * Copy, step 2, all in the caller's one transaction. Makes the copy own
 * exactly `plan.slots`, deletes everything else it restored, and raises
 * its commit sequences (see the module comment). Leaves the backup
 * bookkeeping to the caller.
 */
export function adoptSlots(sql: SqlStorage, plan: PromotionPlan): void {
  requireSlotsPresent(listSlots(sql), plan.slots);
  const wanted = new Set(plan.slots);
  for (const record of listSlots(sql)) {
    if (!wanted.has(record.slot)) {
      // Moved off the source after the restore point: not the copy's.
      purgeSlot(sql, record.slot);
      sql.exec("DELETE FROM slots WHERE slot = ?", record.slot);
    }
  }
  // Restored tracking state belongs to moves that no longer exist.
  sql.exec("DELETE FROM slot_moves");
  sql.exec("DELETE FROM slot_dirty");
  for (const slot of plan.slots) {
    sql.exec(
      "UPDATE slots SET state = 'owned', map_version = ? WHERE slot = ?",
      plan.mapVersion,
      slot,
    );
    const mine = readSlotMeta(sql, slot).seq;
    const theirs = plan.sequences[slot] ?? 0;
    const seq = Math.max(mine, theirs);
    if (seq > 0) {
      writeSlotMeta(sql, slot, { seq, snapshotFloor: seq });
    }
  }
}

/**
 * Restored copy, before a cluster promotion: keep only `slots`, which this
 * copy is authoritative for, as `owned`. Any other slot was being received
 * by a move at the restore point (its rows are partial, and the source's
 * copy holds them all) or does not belong here: its rows are deleted.
 * Idempotent.
 */
export function trimCopy(sql: SqlStorage, slots: readonly number[]): void {
  requireSlotsPresent(listSlots(sql), slots);
  const wanted = new Set(slots);
  for (const record of listSlots(sql)) {
    if (!wanted.has(record.slot)) {
      purgeSlot(sql, record.slot);
      sql.exec("DELETE FROM slots WHERE slot = ?", record.slot);
    } else if (record.state !== "owned") {
      sql.exec("UPDATE slots SET state = 'owned' WHERE slot = ?", record.slot);
    }
  }
  // Restored tracking state belongs to moves that no longer exist.
  sql.exec("DELETE FROM slot_moves");
  sql.exec("DELETE FROM slot_dirty");
}
