/**
 * Slot ownership, as recorded durably inside each shard.
 *
 * This table is the real authority on "may this shard serve this key". The
 * shard map in KV and in Worker memory is only a routing hint; a request
 * that arrives at the wrong shard is rejected here with a typed error, no
 * matter what map the sender believed in.
 *
 * States of a slot inside one shard:
 *
 *   (no row)   never owned here                      -> rejects: stale_map
 *   owned      serves reads and writes
 *   exporting  frozen while its last changes are     -> rejects: slot_migrating
 *              copied away (most of the slot is
 *              copied while still owned; see
 *              slot-moves.ts)
 *   importing  receiving a copy, not yet serving     -> rejects: slot_migrating
 *   released   moved away, data deleted              -> rejects: stale_map
 *
 * The safety property of rebalancing -- a key is never writable on two
 * shards -- follows from the order of transitions the Directory drives:
 *
 *   source: owned -> exporting                      (stops serving FIRST)
 *   target: importing -> owned                      (only after the copy)
 *   source: exporting -> released
 *
 * The source leaves `owned` before the target can enter it, and never
 * returns to `owned`. So at every instant at most one shard has a slot in
 * the `owned` state. Every transition is a synchronous, idempotent SQLite
 * write, so retries and crashes cannot break the order.
 */

import { DomainError } from "../core/errors";
import type { Migration } from "../core/migrations";

/** The state of a slot within one shard. */
export type SlotState = "owned" | "exporting" | "importing" | "released";

/** A slot's ownership record. */
export interface SlotRecord {
  readonly slot: number;
  readonly state: SlotState;
  /** The shard map version at which this state was entered. */
  readonly mapVersion: number;
}

/** Schema of the ownership table. */
export const SLOTS_MIGRATION_STATEMENTS: Migration["statements"] = [
  `CREATE TABLE slots (
     slot INTEGER PRIMARY KEY,
     state TEXT NOT NULL
       CHECK (state IN ('owned', 'exporting', 'importing', 'released')),
     map_version INTEGER NOT NULL
   )`,
];

const SLOT_STATES: readonly SlotState[] = [
  "owned",
  "exporting",
  "importing",
  "released",
];

function toSlotRecord(
  slot: number,
  row: { state: string; map_version: number },
): SlotRecord {
  const state = SLOT_STATES.find((candidate) => candidate === row.state);
  if (state === undefined) {
    // Unreachable: the CHECK constraint only admits the four states.
    throw new Error(`slot ${slot} has unknown state ${row.state}`);
  }
  return { slot, state, mapVersion: row.map_version };
}

/** Reads a slot's record, or null when this shard never held the slot. */
export function findSlot(sql: SqlStorage, slot: number): SlotRecord | null {
  const row = sql
    .exec<{
      state: string;
      map_version: number;
    }>("SELECT state, map_version FROM slots WHERE slot = ?", slot)
    .toArray()[0];
  if (row === undefined) {
    return null;
  }
  return toSlotRecord(slot, row);
}

function writeSlot(
  sql: SqlStorage,
  slot: number,
  state: SlotState,
  mapVersion: number,
): void {
  sql.exec(
    `INSERT INTO slots (slot, state, map_version) VALUES (?, ?, ?)
     ON CONFLICT (slot) DO UPDATE
       SET state = excluded.state, map_version = excluded.map_version`,
    slot,
    state,
    mapVersion,
  );
}

/**
 * The ownership check every data operation runs first, in the same
 * synchronous block as the operation itself, so ownership cannot change
 * between the check and the read or write it guards.
 *
 * @throws DomainError `slot_migrating` while the slot is being moved: the
 *   caller should wait briefly and retry.
 * @throws DomainError `stale_map` when this shard does not own the slot: the
 *   caller routed with an outdated map and must fetch a fresh one.
 */
export function requireOwned(sql: SqlStorage, slot: number): void {
  const record = findSlot(sql, slot);
  if (record?.state === "owned") {
    return;
  }
  if (record?.state === "exporting" || record?.state === "importing") {
    throw new DomainError(
      "slot_migrating",
      `slot ${slot} is being moved between shards`,
    );
  }
  throw new DomainError("stale_map", `slot ${slot} is not owned by this shard`);
}

function conflict(slot: number, action: string, record: SlotRecord | null) {
  return new DomainError(
    "slot_state_conflict",
    `cannot ${action} slot ${slot} in state ${record?.state ?? "none"}`,
  );
}

/**
 * Initial assignment, used once when the cluster is bootstrapped. Only
 * slots this shard has no record of become owned; existing records are left
 * alone, so repeating the call (or a late duplicate arriving after slots
 * have moved) can never resurrect ownership.
 */
export function assignSlots(
  sql: SqlStorage,
  slots: readonly number[],
  mapVersion: number,
): void {
  for (const slot of slots) {
    sql.exec(
      "INSERT INTO slots (slot, state, map_version) VALUES (?, 'owned', ?) ON CONFLICT (slot) DO NOTHING",
      slot,
      mapVersion,
    );
  }
}

/**
 * Source side, step 1: stop serving the slot so its data can be copied.
 * Idempotent while exporting.
 * @throws DomainError `slot_state_conflict` from any other state.
 */
export function beginExport(sql: SqlStorage, slot: number): void {
  const record = findSlot(sql, slot);
  if (record?.state === "exporting") {
    return;
  }
  if (record?.state !== "owned") {
    throw conflict(slot, "export", record);
  }
  writeSlot(sql, slot, "exporting", record.mapVersion);
}

/**
 * Target side, step 1: start receiving a copy of the slot. Allowed for a
 * slot never held here or one released earlier. Idempotent while importing.
 * @throws DomainError `slot_state_conflict` from any other state.
 */
export function beginImport(sql: SqlStorage, slot: number): void {
  const record = findSlot(sql, slot);
  if (record?.state === "importing") {
    return;
  }
  if (record !== null && record.state !== "released") {
    throw conflict(slot, "import", record);
  }
  writeSlot(sql, slot, "importing", record?.mapVersion ?? 0);
}

/**
 * Asserts that the slot is in `state`, for the copy operations.
 * @throws DomainError `slot_state_conflict` otherwise.
 */
export function requireState(
  sql: SqlStorage,
  slot: number,
  state: SlotState,
  action: string,
): void {
  const record = findSlot(sql, slot);
  if (record?.state !== state) {
    throw conflict(slot, action, record);
  }
}

/**
 * Target side, step 2: the copy is complete and the Directory has committed
 * the new map; start serving. Idempotent once owned.
 * @throws DomainError `slot_state_conflict` from any other state.
 */
export function activateSlot(
  sql: SqlStorage,
  slot: number,
  mapVersion: number,
): void {
  const record = findSlot(sql, slot);
  if (record?.state === "owned") {
    return;
  }
  if (record?.state !== "importing") {
    throw conflict(slot, "activate", record);
  }
  writeSlot(sql, slot, "owned", mapVersion);
}

/**
 * Source side, step 2: the target now owns the slot; forget it. The caller
 * deletes the slot's data in the same transaction. Idempotent once released.
 *
 * @returns true when this call performed the release (data must be purged),
 *   false when the slot was already released.
 * @throws DomainError `slot_state_conflict` from any other state.
 */
export function releaseSlot(
  sql: SqlStorage,
  slot: number,
  mapVersion: number,
): boolean {
  const record = findSlot(sql, slot);
  if (record?.state === "released") {
    return false;
  }
  if (record?.state !== "exporting") {
    throw conflict(slot, "release", record);
  }
  writeSlot(sql, slot, "released", mapVersion);
  return true;
}

/**
 * Target side, abort: give up an import that has not been activated. The
 * caller deletes the slot's data in the same transaction. Idempotent: a
 * slot never held here or already released needs nothing.
 *
 * @returns true when this call ended the import (data must be purged).
 * @throws DomainError `slot_state_conflict` when the slot is owned or
 *   exporting here: its move is past the point of no return, or it is not
 *   this shard's import to abort.
 */
export function abortImport(sql: SqlStorage, slot: number): boolean {
  const record = findSlot(sql, slot);
  if (record === null || record.state === "released") {
    return false;
  }
  if (record.state !== "importing") {
    throw conflict(slot, "abort the import of", record);
  }
  writeSlot(sql, slot, "released", record.mapVersion);
  return true;
}

/**
 * Source side, abort: serve the slot again. Idempotent once owned.
 * @throws DomainError `slot_state_conflict` from any other state.
 */
export function abortExport(sql: SqlStorage, slot: number): void {
  const record = findSlot(sql, slot);
  if (record?.state === "owned") {
    return;
  }
  if (record?.state !== "exporting") {
    throw conflict(slot, "abort the export of", record);
  }
  writeSlot(sql, slot, "owned", record.mapVersion);
}

/** Lists every slot record of this shard, ordered by slot. */
export function listSlots(sql: SqlStorage): SlotRecord[] {
  return sql
    .exec<{ slot: number; state: string; map_version: number }>(
      "SELECT slot, state, map_version FROM slots ORDER BY slot",
    )
    .toArray()
    .map((row) => toSlotRecord(row.slot, row));
}
