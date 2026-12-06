/**
 * Which move a slot's migration state belongs to, and which of its rows
 * changed while it was being copied.
 *
 * Move ids
 *  Every move the Directory plans gets an id, and every slot call it makes
 *  carries it. A shard remembers the id of the move that last touched each
 *  slot and refuses a call that names a different one while that move is in
 *  progress. The slot states alone already keep a late call from an earlier
 *  move from doing harm in every sequence we know of; the id makes that
 *  explicit instead of a consequence of state-machine reasoning, and it puts
 *  the move in every refusal so a mismatch is easy to trace.
 *
 *  A slot whose migration state was entered before ids existed has no row
 *  here; calls for it are accepted as before.
 *
 * Copying while serving
 *  A move copies most of a slot while the source still serves it, then
 *  freezes the slot and copies only what changed meanwhile. To know what
 *  changed, the source turns tracking on for the slot BEFORE the first page
 *  is read; from then on, triggers record the primary key of every row of
 *  the slot that is inserted, updated or deleted. Any row the live copy may
 *  have read in an older version is therefore in `slot_dirty`, and the
 *  frozen copy sends its current version, or a delete when it is gone.
 *
 * Neither table is part of the shard's data: they are not logged, backed
 * up or restored. A restored copy is inert and never takes part in moves.
 *
 * There must never be an `await` in this module.
 */

import { LOGGED_TABLES, type ColumnValue, type TableSpec } from "./changelog";
import { DomainError } from "./errors";
import type { Migration } from "./migrations";
import { findSlot } from "./slots";

/** The side of a move a shard is on. */
export type MoveRole = "source" | "target";

/** A shard's record of the move that last touched one of its slots. */
export interface SlotMoveRecord {
  readonly slot: number;
  readonly moveId: string;
  readonly role: MoveRole;
  /** Whether changes to the slot's rows are being recorded. */
  readonly tracking: boolean;
}

/**
 * The tables whose rows travel with a slot and are tracked while it is
 * copied, with their primary keys. Frozen as of the migration that created
 * the triggers. `kv_slots` (one row per slot) is not tracked: the frozen
 * copy always sends it.
 */
const TRACKED_AT_MIGRATION_11: readonly {
  readonly name: string;
  readonly primaryKey: readonly string[];
}[] = [
  { name: "kv_versions", primaryKey: ["key", "seq"] },
  { name: "kv_commits", primaryKey: ["slot", "idempotency_key"] },
  { name: "accounts", primaryKey: ["account_id"] },
  { name: "entries", primaryKey: ["account_id", "version"] },
  { name: "holds", primaryKey: ["account_id", "transfer_id"] },
];

/** The names of the tracked tables. */
export const TRACKED_TABLES: readonly string[] = TRACKED_AT_MIGRATION_11.map(
  (table) => table.name,
);

function trackingTriggers(table: {
  readonly name: string;
  readonly primaryKey: readonly string[];
}): string[] {
  const record = (image: "NEW" | "OLD"): string =>
    `INSERT OR IGNORE INTO slot_dirty (slot, tbl, pk)
       VALUES (${image}.slot, '${table.name}',
               json_array(${table.primaryKey.map((column) => `${image}.${column}`).join(", ")}));`;
  const when = (image: "NEW" | "OLD"): string =>
    `WHEN EXISTS (SELECT 1 FROM slot_moves WHERE slot = ${image}.slot AND tracking = 1)`;
  return [
    `CREATE TRIGGER ${table.name}_track_insert AFTER INSERT ON ${table.name} ${when("NEW")} BEGIN ${record("NEW")} END`,
    `CREATE TRIGGER ${table.name}_track_update AFTER UPDATE ON ${table.name} ${when("NEW")} BEGIN ${record("NEW")} END`,
    `CREATE TRIGGER ${table.name}_track_delete AFTER DELETE ON ${table.name} ${when("OLD")} BEGIN ${record("OLD")} END`,
  ];
}

/** Schema of the move records, the change set and its triggers. */
export const SLOT_MOVES_MIGRATION_STATEMENTS: Migration["statements"] = [
  `CREATE TABLE slot_moves (
     slot INTEGER PRIMARY KEY,
     move_id TEXT NOT NULL,
     role TEXT NOT NULL CHECK (role IN ('source', 'target')),
     tracking INTEGER NOT NULL DEFAULT 0
   )`,
  // pk is the JSON array of the row's primary key values.
  `CREATE TABLE slot_dirty (
     slot INTEGER NOT NULL,
     tbl TEXT NOT NULL,
     pk TEXT NOT NULL,
     PRIMARY KEY (slot, tbl, pk)
   ) WITHOUT ROWID`,
  ...TRACKED_AT_MIGRATION_11.flatMap(trackingTriggers),
];

/** Reads a slot's move record, or null when there is none. */
export function findSlotMove(
  sql: SqlStorage,
  slot: number,
): SlotMoveRecord | null {
  const row = sql
    .exec<{
      move_id: string;
      role: string;
      tracking: number;
    }>("SELECT move_id, role, tracking FROM slot_moves WHERE slot = ?", slot)
    .toArray()[0];
  if (row === undefined) {
    return null;
  }
  return {
    slot,
    moveId: row.move_id,
    role: row.role === "source" ? "source" : "target",
    tracking: row.tracking === 1,
  };
}

function writeSlotMove(
  sql: SqlStorage,
  slot: number,
  moveId: string,
  role: MoveRole,
  tracking: boolean,
): void {
  sql.exec(
    `INSERT INTO slot_moves (slot, move_id, role, tracking) VALUES (?, ?, ?, ?)
     ON CONFLICT (slot) DO UPDATE
       SET move_id = excluded.move_id, role = excluded.role,
           tracking = excluded.tracking`,
    slot,
    moveId,
    role,
    tracking ? 1 : 0,
  );
}

function wrongMove(slot: number, moveId: string, record: SlotMoveRecord) {
  return new DomainError(
    "slot_state_conflict",
    `slot ${slot} belongs to move ${record.moveId}, not ${moveId}`,
  );
}

/**
 * Asserts that a call for `moveId` may act on the slot: the slot's record
 * names that move, or the slot has no record (its migration state predates
 * move ids).
 * @throws DomainError `slot_state_conflict` otherwise.
 */
export function requireMove(
  sql: SqlStorage,
  slot: number,
  moveId: string,
): void {
  const record = findSlotMove(sql, slot);
  if (record !== null && record.moveId !== moveId) {
    throw wrongMove(slot, moveId, record);
  }
}

/**
 * Source, before the live copy: start recording changes to the slot's
 * rows. The slot keeps serving. Repeating the call for the same move keeps
 * the changes recorded so far; a new move starts with an empty set.
 * @throws DomainError `slot_state_conflict` unless the slot is owned and
 *   no other move is copying it.
 */
export function beginTracking(
  sql: SqlStorage,
  slot: number,
  moveId: string,
): void {
  const state = findSlot(sql, slot)?.state ?? "none";
  const record = findSlotMove(sql, slot);
  if (record?.role === "source" && record.tracking) {
    if (record.moveId !== moveId) {
      throw wrongMove(slot, moveId, record);
    }
    if (state === "owned" || state === "exporting") {
      return;
    }
  }
  if (state !== "owned") {
    throw new DomainError(
      "slot_state_conflict",
      `cannot copy slot ${slot} in state ${state}`,
    );
  }
  sql.exec("DELETE FROM slot_dirty WHERE slot = ?", slot);
  writeSlotMove(sql, slot, moveId, "source", true);
}

/**
 * Source, when freezing: records the move. Keeps tracking on if the live
 * copy turned it on, so nothing changed by the slot's own maintenance
 * while frozen goes unrecorded.
 * @throws DomainError `slot_state_conflict` when another move is copying
 *   the slot.
 */
export function claimForExport(
  sql: SqlStorage,
  slot: number,
  moveId: string,
): void {
  const record = findSlotMove(sql, slot);
  if (record?.role === "source" && record.tracking) {
    if (record.moveId !== moveId) {
      throw wrongMove(slot, moveId, record);
    }
    return;
  }
  if (findSlot(sql, slot)?.state === "exporting") {
    // Already frozen: by this move, or by one from before move ids.
    requireMove(sql, slot, moveId);
    return;
  }
  writeSlotMove(sql, slot, moveId, "source", false);
}

/**
 * Whether the slot is being copied live for `moveId`: still owned, with
 * tracking on for that move. Pages may then be read while it serves.
 */
export function isTrackedFor(
  sql: SqlStorage,
  slot: number,
  moveId: string,
): boolean {
  const record = findSlotMove(sql, slot);
  return (
    record?.role === "source" &&
    record.tracking &&
    record.moveId === moveId &&
    findSlot(sql, slot)?.state === "owned"
  );
}

/**
 * Target, when an import starts: records the move. A different move
 * replaces the record of whatever touched the slot before.
 */
export function claimForImport(
  sql: SqlStorage,
  slot: number,
  moveId: string,
): void {
  writeSlotMove(sql, slot, moveId, "target", false);
}

/** Source, on release: stop tracking and forget the change set. */
export function endTracking(sql: SqlStorage, slot: number): void {
  sql.exec("UPDATE slot_moves SET tracking = 0 WHERE slot = ?", slot);
  sql.exec("DELETE FROM slot_dirty WHERE slot = ?", slot);
}

/** How many rows of the slot changed since tracking began. */
export function dirtyCount(sql: SqlStorage, slot: number): number {
  return sql
    .exec<{
      n: number;
    }>("SELECT COUNT(*) AS n FROM slot_dirty WHERE slot = ?", slot)
    .one().n;
}

/** The current image of one changed row: its full row, or gone. */
export interface RowChange {
  readonly table: string;
  readonly op: "put" | "del";
  /** The full row for "put"; the primary key values for "del". */
  readonly row: readonly ColumnValue[];
}

/** Where the frozen copy of the change set stands. */
export interface DeltaCursor {
  readonly tbl: string;
  readonly pk: string;
}

/** One page of the change set. */
export interface DeltaPage {
  readonly changes: readonly RowChange[];
  /** Cursor for the next page, or null when the change set is exhausted. */
  readonly next: DeltaCursor | null;
}

function trackedSpec(table: string): TableSpec {
  const spec = LOGGED_TABLES.find((candidate) => candidate.name === table);
  if (spec === undefined || !TRACKED_TABLES.includes(table)) {
    throw new DomainError(
      "invalid_request",
      `table ${table} does not travel with a slot`,
    );
  }
  return spec;
}

/**
 * Reads the current image of up to `maxRows` changed rows of the slot,
 * after `after` (null for the start), within a byte budget.
 */
export function readDelta(
  sql: SqlStorage,
  slot: number,
  after: DeltaCursor | null,
  maxRows: number,
  maxBytes: number,
): DeltaPage {
  const changes: RowChange[] = [];
  let bytes = 0;
  let last: DeltaCursor | null = null;
  let exhausted = true;
  const dirty = sql
    .exec<{ tbl: string; pk: string }>(
      `SELECT tbl, pk FROM slot_dirty
       WHERE slot = ? AND (tbl, pk) > (?, ?)
       ORDER BY tbl, pk LIMIT ?`,
      slot,
      after?.tbl ?? "",
      after?.pk ?? "",
      maxRows + 1,
    )
    .toArray();
  for (const { tbl, pk } of dirty) {
    if (
      changes.length === maxRows ||
      (changes.length > 0 && bytes >= maxBytes)
    ) {
      exhausted = false;
      break;
    }
    const spec = trackedSpec(tbl);
    // Written by the triggers as a JSON array of the key's column values.
    const key = JSON.parse(pk) as ColumnValue[];
    const current = sql
      .exec(
        `SELECT ${spec.columns.join(", ")} FROM ${spec.name}
         WHERE ${spec.primaryKey.map((column) => `${column} = ?`).join(" AND ")}`,
        ...key,
      )
      .raw()
      .next().value as ColumnValue[] | undefined;
    if (current === undefined) {
      changes.push({ table: tbl, op: "del", row: key });
    } else {
      changes.push({ table: tbl, op: "put", row: current });
      for (const value of current) {
        bytes += typeof value === "string" ? value.length : 8;
      }
    }
    last = { tbl, pk };
  }
  return { changes, next: exhausted ? null : last };
}

/**
 * Applies changed-row images to the target. Each image must belong to
 * `slot`; deletes are confined to it. Idempotent. Must run inside the
 * transaction that checked the slot is importing.
 * @throws DomainError `invalid_request` for an image of another slot or of
 *   a table that does not travel with slots.
 */
export function applyDelta(
  sql: SqlStorage,
  slot: number,
  changes: readonly RowChange[],
): void {
  for (const change of changes) {
    const spec = trackedSpec(change.table);
    if (change.op === "put") {
      const slotIndex = spec.columns.indexOf("slot");
      if (
        change.row.length !== spec.columns.length ||
        change.row[slotIndex] !== slot
      ) {
        throw new DomainError(
          "invalid_request",
          `a row image for ${change.table} does not belong to slot ${slot}`,
        );
      }
      sql.exec(
        `INSERT OR REPLACE INTO ${spec.name} (${spec.columns.join(", ")})
         VALUES (${spec.columns.map(() => "?").join(", ")})`,
        ...change.row,
      );
      continue;
    }
    if (change.row.length !== spec.primaryKey.length) {
      throw new DomainError(
        "invalid_request",
        `a delete image for ${change.table} has the wrong key length`,
      );
    }
    sql.exec(
      `DELETE FROM ${spec.name}
       WHERE ${spec.primaryKey.map((column) => `${column} = ?`).join(" AND ")}
         AND slot = ?`,
      ...change.row,
      slot,
    );
  }
}
