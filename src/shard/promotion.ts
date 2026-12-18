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
 * writable on two shards, the same rule a slot move follows (slots/ownership.ts).
 *
 * A copy cannot be discarded while a promotion names it. Should one be
 * gone all the same before any copy took over (no longer a restored copy,
 * or restored again from another source or point than the plan says), the
 * Directory abandons the promotion: each old shard serves its fenced
 * slots again (unfenceSlots), with every row still there, and the map
 * never changes. Every copy is checked before the first takes over, and
 * a copy takes over only for the promotion the Directory has in progress
 * for it, only as the restore it was planned from, and not once the
 * promotion is abandoned. Late calls of a promotion change nothing (see
 * ended_promotions below).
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

import { BACKUP_RETENTION_MS } from "../backup/backup";
import { DomainError } from "../core/errors";
import { readSlotMeta, writeSlotMeta } from "../kv/kv";
import { endLeases } from "../kv/leases";
import { endTracking } from "./slot-moves";
import { purgeSlot } from "./slot-data";
import { findSlot, listSlots, type SlotRecord } from "../slots/ownership";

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
 * Which promotions are over for this shard. Calls of a promotion may arrive late: delayed in the network,
 * repeated by a retry whose first attempt also landed, or sent by a run
 * of the Directory that read the promotion before it moved on. Slot moves
 * order such calls with fences (slot-moves.ts); a promotion's calls carry
 * its id instead:
 *
 * - an old shard records the id as ended when it unfences (the promotion
 *   was abandoned) or purges (it finished), and refuses a fence of an
 *   ended promotion, which would otherwise fence its slots again with
 *   nothing left to unfence them;
 * - an old shard does nothing for an unfence of an ended promotion: the
 *   first one did it all, and a late one must not hand back a slot that a
 *   later promotion fenced and gave to its copy (nor forget that copy as
 *   an heir of its large values);
 * - a copy records the id as ended when the Directory abandons the
 *   promotion (Shard.endPromotion), and refuses to take over in it;
 * - if a copy took over all the same (its takeover was already past the
 *   Directory's question), the abandonment is called off and every copy
 *   forgets the id again (Shard.reopenPromotion) before any copy is asked
 *   to take over: otherwise the copies that recorded it would refuse for
 *   good a promotion that can no longer be undone. The missing copy is
 *   told too, so restoring it as planned afterwards is enough.
 *
 * Not logged or backed up, like `promotions`: they only have to outlive
 * the calls of a promotion.
 */
export const PROMOTION_END_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE ended_promotions (
     promotion_id TEXT PRIMARY KEY,
     ended_at INTEGER NOT NULL
   )`,
];

/**
 * The latest abandonment round of each promotion a copy reopened
 * (Shard.reopenPromotion). endPromotion is retried, so a retry whose first
 * attempt also landed can reach the copy after the reopen: an end of a
 * round no later than this one is ignored. Not logged, like
 * `ended_promotions`.
 */
export const PROMOTION_REOPEN_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE reopened_promotions (
     promotion_id TEXT PRIMARY KEY,
     round INTEGER NOT NULL,
     reopened_at INTEGER NOT NULL
   )`,
];

/**
 * How long an ended promotion's id is remembered: far longer than any
 * call of it can be delayed.
 */
export const ENDED_PROMOTION_RETENTION_MS = 30 * 24 * 3_600_000;

/** Records that `promotionId` is over here, and forgets very old ones. */
export function recordEnded(
  sql: SqlStorage,
  promotionId: string,
  now: number,
): void {
  sql.exec(
    "DELETE FROM ended_promotions WHERE ended_at < ?",
    now - ENDED_PROMOTION_RETENTION_MS,
  );
  sql.exec(
    `INSERT INTO ended_promotions (promotion_id, ended_at)
     VALUES (?, ?) ON CONFLICT DO NOTHING`,
    promotionId,
    now,
  );
}

/**
 * Forgets that `promotionId` is over here: the Directory abandoned it, but
 * another copy took over first, so the promotion carries on after all
 * (see Shard.reopenPromotion). Remembers `round`, the abandonment called
 * off, when given (a Directory from before rounds sends none).
 */
export function forgetEnded(
  sql: SqlStorage,
  promotionId: string,
  round: number | undefined,
  now: number,
): void {
  sql.exec("DELETE FROM ended_promotions WHERE promotion_id = ?", promotionId);
  if (round === undefined) {
    return;
  }
  sql.exec(
    "DELETE FROM reopened_promotions WHERE reopened_at < ?",
    now - ENDED_PROMOTION_RETENTION_MS,
  );
  sql.exec(
    `INSERT INTO reopened_promotions (promotion_id, round, reopened_at)
     VALUES (?, ?, ?)
     ON CONFLICT (promotion_id) DO UPDATE
       SET round = MAX(round, excluded.round), reopened_at = excluded.reopened_at`,
    promotionId,
    round,
    now,
  );
}

/**
 * Whether an end of `promotionId` in abandonment round `round` is stale:
 * a reopen of that round or a later one reached this copy first.
 */
export function isStaleEnd(
  sql: SqlStorage,
  promotionId: string,
  round: number | undefined,
): boolean {
  if (round === undefined) {
    return false;
  }
  const reopened = sql
    .exec<{ round: number }>(
      "SELECT round FROM reopened_promotions WHERE promotion_id = ?",
      promotionId,
    )
    .toArray()[0]?.round;
  return reopened !== undefined && round <= reopened;
}

/** Whether `promotionId` is over here. */
export function hasEnded(sql: SqlStorage, promotionId: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM ended_promotions WHERE promotion_id = ?",
        promotionId,
      )
      .toArray().length > 0
  );
}

/**
 * @throws DomainError `promotion_refused` when `promotionId` is over here:
 *   a late call of it must change nothing.
 */
export function requireNotEnded(sql: SqlStorage, promotionId: string): void {
  if (hasEnded(sql, promotionId)) {
    throw new DomainError(
      "promotion_refused",
      `promotion ${promotionId} is over; its late call is refused`,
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
 * shard still serves. Answers how many live branches it dropped.
 * @throws DomainError `slot_state_conflict` unless the slot is released.
 */
export function purgeFencedSlot(sql: SqlStorage, slot: number): number {
  const record = findSlot(sql, slot);
  if (record?.state !== "released") {
    throw conflict(slot, "purge", record);
  }
  endTracking(sql, slot);
  // Answers the live branches dropped: the copy, restored from R2, has
  // none (kv/branches.ts).
  return purgeSlot(sql, slot);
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

/** A day, in milliseconds. */
const DAY_MS = 24 * 60 * 60 * 1_000;

/**
 * How long after its source replaced the state it holds a restored copy
 * may still be planned for promotion: BACKUP_RETENTION_MS, the bound a
 * restore itself checks (backup.ts `restoreFromBackup`).
 *
 * Why there is a bound at all. A large value's R2 object is deleted
 * BLOB_GRACE_MS (32 days, src/kv/kv.ts) after the version that referred
 * to it was replaced. Live shards ask only the map's shards and the heirs
 * of a promotion whether a value is still in use (shard.ts
 * `sweepExpired`); an inert copy is neither, so a value only it still
 * refers to is deleted on schedule while it waits. Promoted later, it
 * would serve 500s ("a large value's bytes are missing") for those keys.
 */
export const COPY_PROMOTABLE_MS = BACKUP_RETENTION_MS;
/**
 * ...and how long a copy may still take over once a promotion was
 * planned in time: a day more, so that a promotion planned just inside
 * the bound can finish, and still a day before the first object it may
 * need can be deleted (BLOB_GRACE_MS).
 */
export const COPY_TAKEOVER_MS = COPY_PROMOTABLE_MS + DAY_MS;

/**
 * Why a finished restored copy may not be promoted because of its age, or
 * null when it may: refused once its source replaced the state it holds
 * `bound` or more ago (see COPY_PROMOTABLE_MS), and refused for a copy
 * restored by code from before that time was recorded (whose age is not
 * known), or one whose status lacks it (a shard on older code).
 */
export function staleCopyRefusal(
  copy: string,
  state: { readonly restoredReplacedAt?: number | null },
  now: number,
  bound: number,
): string | null {
  const replacedAt = state.restoredReplacedAt ?? null;
  if (replacedAt === null) {
    return `${copy} was restored by an earlier version of stratadb, which did not record how old its state is; restore it again to promote it`;
  }
  if (replacedAt <= now - bound) {
    return `the state ${copy} was restored to was replaced on its source more than ${Math.floor(bound / DAY_MS)} days ago, so large values it refers to may be gone from R2; restore it again from a later point`;
  }
  return null;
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
  const records = listSlots(sql);
  requireSlotsPresent(records, plan.slots);
  const wanted = new Set(plan.slots);
  for (const record of records) {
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
    const seq = theirs > mine ? theirs + 1 : mine;
    if (seq > 0) {
      writeSlotMeta(sql, slot, { seq, snapshotFloor: seq });
    }
    // The source may have handed the leases on after the restore point:
    // no token issued before the promotion passes a fence after it.
    endLeases(sql, slot);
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
  const records = listSlots(sql);
  requireSlotsPresent(records, slots);
  const wanted = new Set(slots);
  for (const record of records) {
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
