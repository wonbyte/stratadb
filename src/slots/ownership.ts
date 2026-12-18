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

/**
 * A slot a shard holds only in part, for tenant placement
 * (docs/architecture.md, "Tenant placement"):
 *
 *   carved  the keys under `prefix` are leaving, or have left, for the
 *           placement's shard: served while `tracking` (copied live),
 *           refused with `slot_migrating` while `exporting` (frozen) and
 *           with `stale_map` once `released`;
 *   only    a placement's shard: it serves the slot's keys under `prefix`
 *           and refuses every other key (`stale_map`); state `owned`.
 *
 * A key routes by its slot alone, so these are what keep a placed
 * prefix's keys in one place while the rest of its slot stays where it
 * was. A slot with no row here is held whole, as before placements.
 */
export interface SlotRestriction {
  readonly slot: number;
  readonly prefix: string;
  readonly kind: "carved" | "only";
  readonly state: "tracking" | "exporting" | "released" | "owned";
}

/** A slot's ownership record. */
export interface SlotRecord {
  readonly slot: number;
  readonly state: SlotState;
  /** The shard map version at which this state was entered. */
  readonly mapVersion: number;
  /**
   * The slot's placement restrictions; absent when it is held whole (so
   * that a record, and the RPC answers made of it, are as before
   * placements while none is in use).
   */
  readonly restrictions?: readonly SlotRestriction[];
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

/**
 * Schema of the placement restrictions (see SlotRestriction). Not data:
 * neither logged nor backed up (changelog.ts), like `slot_moves`; a slot
 * move carries a slot's restrictions with it (slot-data.ts).
 */
export const SLOT_PREFIXES_MIGRATION_STATEMENTS: Migration["statements"] = [
  `CREATE TABLE slot_prefixes (
     slot INTEGER NOT NULL,
     prefix TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('carved', 'only')),
     state TEXT NOT NULL
       CHECK (state IN ('tracking', 'exporting', 'released', 'owned')),
     PRIMARY KEY (slot, prefix)
   ) WITHOUT ROWID`,
];

const SLOT_STATES: readonly SlotState[] = [
  "owned",
  "exporting",
  "importing",
  "released",
];

function toSlotRecord(
  slot: number,
  row: { state: string; map_version: number; restrictions?: string | null },
): SlotRecord {
  const state = SLOT_STATES.find((candidate) => candidate === row.state);
  if (state === undefined) {
    // Unreachable: the CHECK constraint only admits the four states.
    throw new Error(`slot ${slot} has unknown state ${row.state}`);
  }
  return row.restrictions === undefined || row.restrictions === null
    ? { slot, state, mapVersion: row.map_version }
    : {
        slot,
        state,
        mapVersion: row.map_version,
        restrictions: parseRestrictions(slot, row.restrictions),
      };
}

/** Reads the JSON the queries below make of a slot's restrictions. */
function parseRestrictions(slot: number, json: string): SlotRestriction[] {
  // Made by json_group_array(json_array(prefix, kind, state)) over rows
  // the CHECK constraints admit.
  return (JSON.parse(json) as [string, string, string][]).map(
    ([prefix, kind, state]) => ({
      slot,
      prefix,
      kind: kind === "only" ? "only" : "carved",
      state:
        state === "tracking" ||
        state === "exporting" ||
        state === "released" ||
        state === "owned"
          ? state
          : "released",
    }),
  );
}

/**
 * The restrictions of the slot of the row at hand, as JSON, or null when
 * it has none: one subquery of the same statement, so that a slot held
 * whole costs no statement more than before placements.
 */
const RESTRICTIONS_COLUMN = `CASE WHEN EXISTS (SELECT 1 FROM slot_prefixes AS p WHERE p.slot = slots.slot)
       THEN (SELECT json_group_array(json_array(p.prefix, p.kind, p.state))
             FROM slot_prefixes AS p WHERE p.slot = slots.slot)
     END AS restrictions`;

/** Reads a slot's record, or null when this shard never held the slot. */
export function findSlot(sql: SqlStorage, slot: number): SlotRecord | null {
  const row = sql
    .exec<{
      state: string;
      map_version: number;
      restrictions: string | null;
    }>(
      `SELECT state, map_version, ${RESTRICTIONS_COLUMN} FROM slots WHERE slot = ?`,
      slot,
    )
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
 *
 * @param keys the keys (or lease or queue names, or a scan's prefix,
 *   which a placement's prefix cannot split: shard-map.ts
 *   validatePlacementPrefix) the operation reads or writes, checked
 *   against the slot's placement restrictions; null for what is not
 *   keyed by a key (the ledger), which a placement's shard never holds.
 *   With no restriction on the slot, nothing more is read.
 */
export function requireOwned(
  sql: SqlStorage,
  slot: number,
  keys: readonly string[] | null,
): void {
  requireServes(requireOwnedSlot(sql, slot), keys);
}

/**
 * The slot part of {@link requireOwned} alone, for a step of a
 * multi-slot transaction's part that was prepared here: its prepare
 * checked its keys, and no slot is frozen while it holds parts
 * (requireNoParts), so the keys are still this shard's.
 * @returns the slot's record.
 * @throws DomainError as {@link requireOwned}.
 */
export function requireOwnedSlot(sql: SqlStorage, slot: number): SlotRecord {
  const record = findSlot(sql, slot);
  if (record?.state === "owned") {
    return record;
  }
  if (record?.state === "exporting" || record?.state === "importing") {
    throw new DomainError(
      "slot_migrating",
      `slot ${slot} is being moved between shards`,
    );
  }
  throw new DomainError("stale_map", `slot ${slot} is not owned by this shard`);
}

/** What a slot's restrictions say of one key. */
function keyVerdict(
  restrictions: readonly SlotRestriction[],
  key: string | null,
): "ok" | "stale_map" | "slot_migrating" {
  const only = restrictions.find((restriction) => restriction.kind === "only");
  if (only !== undefined) {
    return key !== null && key.startsWith(only.prefix) ? "ok" : "stale_map";
  }
  if (key === null) {
    return "ok";
  }
  const carve = restrictions.find(
    (restriction) =>
      restriction.kind === "carved" && key.startsWith(restriction.prefix),
  );
  if (carve === undefined || carve.state === "tracking") {
    return "ok";
  }
  return carve.state === "exporting" ? "slot_migrating" : "stale_map";
}

/**
 * The key check of {@link requireOwned}, for a slot this shard serves:
 * every key must be one the slot's restrictions leave here. A key it
 * gave up (or does not hold) is `stale_map` before a key being frozen is
 * `slot_migrating`, whatever the other keys: a caller with an old map
 * learns of the placement and splits its keys (a batch read reads each
 * part apart), and a commit's keys are refused as not colocated by the
 * map that knows it (shard-map.ts requireWholeSlotParts), never by the
 * shard, whose answer then depends on how far a migration has gone.
 * @throws DomainError `stale_map`, `slot_migrating`.
 */
export function requireServes(
  record: SlotRecord,
  keys: readonly string[] | null,
): void {
  const restrictions = record.restrictions;
  if (restrictions === undefined) {
    return;
  }
  const verdicts = new Set(
    (keys === null ? [null] : keys).map((key) => keyVerdict(restrictions, key)),
  );
  if (verdicts.has("stale_map")) {
    throw new DomainError(
      "stale_map",
      `slot ${record.slot} is not owned by this shard for these keys`,
    );
  }
  if (verdicts.has("slot_migrating")) {
    throw new DomainError(
      "slot_migrating",
      `slot ${record.slot} is being moved between shards`,
    );
  }
}

/** Lists the restrictions of `slot`. */
export function slotRestrictions(
  sql: SqlStorage,
  slot: number,
): SlotRestriction[] {
  return findSlot(sql, slot)?.restrictions?.slice() ?? [];
}

/** Lists every restriction this shard keeps, ordered by slot and prefix. */
export function listRestrictions(sql: SqlStorage): SlotRestriction[] {
  return sql
    .exec<{ slot: number; prefix: string; kind: string; state: string }>(
      "SELECT slot, prefix, kind, state FROM slot_prefixes ORDER BY slot, prefix",
    )
    .toArray()
    .flatMap((row) =>
      parseRestrictions(
        row.slot,
        JSON.stringify([[row.prefix, row.kind, row.state]]),
      ),
    );
}

/** Sets (or replaces) one restriction of a slot. */
export function writeRestriction(
  sql: SqlStorage,
  restriction: SlotRestriction,
): void {
  sql.exec(
    `INSERT INTO slot_prefixes (slot, prefix, kind, state) VALUES (?, ?, ?, ?)
     ON CONFLICT (slot, prefix) DO UPDATE
       SET kind = excluded.kind, state = excluded.state`,
    restriction.slot,
    restriction.prefix,
    restriction.kind,
    restriction.state,
  );
}

/** Forgets one restriction of a slot. */
export function deleteRestriction(
  sql: SqlStorage,
  slot: number,
  prefix: string,
): void {
  sql.exec(
    "DELETE FROM slot_prefixes WHERE slot = ? AND prefix = ?",
    slot,
    prefix,
  );
}

/** Forgets every restriction of a slot (it leaves, or arrives afresh). */
export function clearRestrictions(sql: SqlStorage, slot: number): void {
  sql.exec("DELETE FROM slot_prefixes WHERE slot = ?", slot);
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

/** The records of the slots this shard serves reads for (owned, exporting). */
export function servedSlotRecords(sql: SqlStorage): SlotRecord[] {
  return sql
    .exec<{
      slot: number;
      state: string;
      map_version: number;
      restrictions: string | null;
    }>(
      `SELECT slot, state, map_version, ${RESTRICTIONS_COLUMN} FROM slots
       WHERE state IN ('owned', 'exporting')`,
    )
    .toArray()
    .map((row) => toSlotRecord(row.slot, row));
}

/** Lists every slot record of this shard, ordered by slot. */
export function listSlots(sql: SqlStorage): SlotRecord[] {
  return sql
    .exec<{
      slot: number;
      state: string;
      map_version: number;
      restrictions: string | null;
    }>(
      `SELECT slot, state, map_version, ${RESTRICTIONS_COLUMN} FROM slots ORDER BY slot`,
    )
    .toArray()
    .map((row) => toSlotRecord(row.slot, row));
}
