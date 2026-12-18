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
 * Fences
 *  A call can arrive long after it was sent: a Directory step that crashed
 *  or was evicted may leave one in flight, and the restarted Directory
 *  repeats the step, moves on and may even finish or abort the move before
 *  it lands. Move ids cannot order such a call within its own move, nor
 *  tell an old move from a new one. So every call also carries a fence:
 *  each state change of a move in the Directory takes a new number from
 *  one counter that only grows (directory.ts), and a call carries the
 *  number of the state its step started from. Here each slot keeps the
 *  highest fence it has accepted (`fence` in its row), and a call with a
 *  lower one is refused (`requireFresh`). That gives:
 *   - a late call of an earlier step is refused once a call of a later
 *     step reached the slot: a live page after the frozen pass began
 *     (which would put an older row over a newer one), or a freeze or an
 *     import after the move's abort;
 *   - an abort leaves its move id and fence behind even where it found
 *     nothing to undo, a tombstone that refuses whatever of the move is
 *     still in flight;
 *   - a released slot, or one never held, takes an import only of a move
 *     newer than the last that touched it, so a late import of an old move
 *     cannot reopen it; and an import of an older move still open here
 *     (its move was aborted without this shard, see abortMove) is replaced
 *     by a newer move's, since the Directory runs one move of a slot at a
 *     time.
 *  Reads record nothing. A refused call changes nothing: the transaction
 *  that checked rolls back. Rows from before fences have fence 0, and a
 *  call from a Directory of that age carries none and counts as 0: it is
 *  ordered before every fenced call, and refused once one has reached the
 *  slot.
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

import {
  LOGGED_TABLES,
  type ColumnValue,
  type TableSpec,
} from "../backup/changelog";
import { DomainError } from "../core/errors";
import type { Migration } from "../core/migrations";
import { findSlot } from "../slots/ownership";

/** The side of a move a shard is on. */
export type MoveRole = "source" | "target";

/** A shard's record of the move that last touched one of its slots. */
export interface SlotMoveRecord {
  readonly slot: number;
  readonly moveId: string;
  readonly role: MoveRole;
  /** Whether changes to the slot's rows are being recorded. */
  readonly tracking: boolean;
  /** The highest fence accepted for the slot. See the module comment. */
  readonly fence: number;
}

/** The fence of a call from a Directory that predates fences. */
export const UNFENCED = 0;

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

/** Tracked tables created after migration 11, by the migration named. */
const TRACKED_AFTER_MIGRATION_11: readonly {
  readonly name: string;
  readonly primaryKey: readonly string[];
}[] = [
  // Shard migration 22.
  { name: "lost_legs", primaryKey: ["account_id", "transfer_id"] },
  // Shard migration 31.
  { name: "leases", primaryKey: ["name"] },
  { name: "queue_items", primaryKey: ["queue", "id"] },
];

/** The names of the tracked tables. */
export const TRACKED_TABLES: readonly string[] = [
  ...TRACKED_AT_MIGRATION_11,
  ...TRACKED_AFTER_MIGRATION_11,
].map((table) => table.name);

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

/**
 * The tracking triggers of a table created after migration 11, for the
 * migration that creates it.
 */
export function trackingStatements(table: string): string[] {
  const spec = TRACKED_AFTER_MIGRATION_11.find(
    (candidate) => candidate.name === table,
  );
  if (spec === undefined) {
    throw new Error(`table ${table} is not tracked`);
  }
  return trackingTriggers(spec);
}

/** The fence of each slot's moves. See the module comment. */
export const SLOT_MOVE_FENCE_MIGRATION_STATEMENTS: Migration["statements"] = [
  "ALTER TABLE slot_moves ADD COLUMN fence INTEGER NOT NULL DEFAULT 0",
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
      fence: number;
    }>(
      "SELECT move_id, role, tracking, fence FROM slot_moves WHERE slot = ?",
      slot,
    )
    .toArray()[0];
  if (row === undefined) {
    return null;
  }
  return {
    slot,
    moveId: row.move_id,
    role: row.role === "source" ? "source" : "target",
    tracking: row.tracking === 1,
    fence: row.fence,
  };
}

/** Writes a slot's move record. Its fence never goes down. */
function writeSlotMove(
  sql: SqlStorage,
  slot: number,
  moveId: string,
  role: MoveRole,
  tracking: boolean,
  fence: number,
): void {
  sql.exec(
    `INSERT INTO slot_moves (slot, move_id, role, tracking, fence)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (slot) DO UPDATE
       SET move_id = excluded.move_id, role = excluded.role,
           tracking = excluded.tracking,
           fence = MAX(slot_moves.fence, excluded.fence)`,
    slot,
    moveId,
    role,
    tracking ? 1 : 0,
    fence,
  );
}

/**
 * Asserts that a call is not older than the newest one the slot accepted.
 * Every slot call runs this first.
 * @throws DomainError `slot_state_conflict` when its fence is lower.
 */
export function requireFresh(
  sql: SqlStorage,
  slot: number,
  moveId: string,
  fence: number,
): void {
  const record = findSlotMove(sql, slot);
  if (record !== null && fence < record.fence) {
    throw new DomainError(
      "slot_state_conflict",
      `a call of move ${moveId} at fence ${fence} for slot ${slot} is older than fence ${record.fence} (move ${record.moveId})`,
    );
  }
}

/**
 * Raises the slot's fence to that of a call that changed something. Runs
 * last in the call's transaction, after requireFresh and the change, so a
 * call that is refused or throws records nothing.
 */
export function recordFence(
  sql: SqlStorage,
  slot: number,
  fence: number,
): void {
  sql.exec(
    "UPDATE slot_moves SET fence = MAX(fence, ?) WHERE slot = ?",
    fence,
    slot,
  );
}

/**
 * Asserts that a move may start an import on the slot: the slot has no
 * record, or its record is of an older move (a lower fence). Fresh calls
 * of the same fence cannot be of another move, except two from before
 * fences (both 0): those are refused, so a released slot never takes an
 * import of a move it cannot place after the one that released it.
 * @throws DomainError `slot_state_conflict` otherwise.
 */
export function requireNewerMove(
  sql: SqlStorage,
  slot: number,
  moveId: string,
  fence: number,
): void {
  const record = findSlotMove(sql, slot);
  if (record !== null && record.fence >= fence) {
    throw new DomainError(
      "slot_state_conflict",
      `slot ${slot} was last touched by move ${record.moveId} at fence ${record.fence}; move ${moveId} at fence ${fence} is not newer`,
    );
  }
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
  fence: number,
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
  writeSlotMove(sql, slot, moveId, "source", true, fence);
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
  fence: number,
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
  writeSlotMove(sql, slot, moveId, "source", false, fence);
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
 * replaces the record of whatever touched the slot before (the caller has
 * checked that it is newer: requireNewerMove).
 */
export function claimForImport(
  sql: SqlStorage,
  slot: number,
  moveId: string,
  fence: number,
): void {
  writeSlotMove(sql, slot, moveId, "target", false, fence);
}

/**
 * Either side, when a move is aborted: records the move as the last to
 * touch the slot, at the abort's fence, whatever was there. The tombstone
 * of the move: a late call of it carries a lower fence and is refused.
 */
export function markAborted(
  sql: SqlStorage,
  slot: number,
  moveId: string,
  role: MoveRole,
  fence: number,
): void {
  writeSlotMove(sql, slot, moveId, role, false, fence);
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

/**
 * Tracked tables (TRACKED_TABLES) whose rows may be deleted and made
 * afresh under the same key, and the column that tells one such row from
 * the next (see applyDelta). kv_versions rows are never made again (their
 * key holds the sequence number). A multi-slot transaction's parts and
 * locks never travel with a slot: a slot with parts is never frozen or
 * fenced (requireNoParts).
 */
const GENERATION_COLUMNS: ReadonlyMap<string, string> = new Map([
  ["holds", "attempt"],
  ["kv_commits", "seq"],
  // A lease released (or expired) and acquired again: a new token.
  ["leases", "token"],
]);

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
  /** Which changed rows to send (a carve's: slot-data.ts); null: all. */
  keep: ((tbl: string, pk: string) => boolean) | null = null,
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
    if (keep !== null && !keep(tbl, pk)) {
      // Passed over, but the cursor moves past it.
      last = { tbl, pk };
      continue;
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
  if (exhausted && dirty.length > maxRows) {
    // Every row read was looked at (rows passed over by `keep` make no
    // change), and there may be more after the last.
    exhausted = false;
  }
  return { changes, next: exhausted ? null : last };
}

/**
 * Applies changed-row images to the target. Each image must belong to
 * `slot`; deletes are confined to it. Idempotent. Must run inside the
 * transaction that checked the slot is importing.
 *
 * An image from a source running older code, from before a column was
 * added (during a deploy, or after a rollback), has fewer values: a row
 * the target already holds keeps its own values of the missing trailing
 * columns (when it is the same row: GENERATION_COLUMNS), and a new row
 * gets their schema defaults, as the migration that added them gave them
 * to the rows that existed then (as applyRow does for a restore). An image
 * from newer code, with more columns than this code knows, is refused;
 * the runbook says not to rebalance during a deploy.
 * @throws DomainError `invalid_request` for an image of another slot, one
 *   with more values than the table has columns or without its key and
 *   slot, or of a table that does not travel with slots.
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
      const needed = Math.max(
        slotIndex,
        ...spec.primaryKey.map((column) => spec.columns.indexOf(column)),
      );
      if (
        change.row.length > spec.columns.length ||
        change.row.length <= needed ||
        change.row[slotIndex] !== slot
      ) {
        throw new DomainError(
          "invalid_request",
          `a row image for ${change.table} does not belong to slot ${slot}`,
        );
      }
      const columns = spec.columns.slice(0, change.row.length);
      if (columns.length < spec.columns.length) {
        // A short image updates only the columns it has: a row the target
        // already holds keeps its own trailing values (copied in full
        // before the source was rolled back to code without them), if it
        // is still the same row. A table whose rows are made afresh under
        // the same key (a hold or part of a new attempt, a commit record
        // of a new commit) names the column that tells them apart: a row
        // of another generation takes the schema defaults, as the source
        // gave its own new row, never the old row's trailing values.
        const key = spec.primaryKey.map(
          (column) => change.row[spec.columns.indexOf(column)] ?? null,
        );
        const where = spec.primaryKey
          .map((column) => `${column} = ?`)
          .join(" AND ");
        const generationIndex = spec.columns.indexOf(
          GENERATION_COLUMNS.get(spec.name) ?? "",
        );
        const heldRow = sql
          .exec(
            `SELECT ${spec.columns.join(", ")} FROM ${spec.name}
             WHERE ${where}`,
            ...key,
          )
          .raw()
          .next().value as ColumnValue[] | undefined;
        const held =
          heldRow !== undefined &&
          (generationIndex < 0 ||
            (generationIndex < change.row.length &&
              heldRow[generationIndex] === change.row[generationIndex]));
        if (held) {
          sql.exec(
            `UPDATE OR REPLACE ${spec.name}
             SET ${columns.map((column) => `${column} = ?`).join(", ")}
             WHERE ${where}`,
            ...change.row,
            ...key,
          );
          continue;
        }
      }
      sql.exec(
        `INSERT OR REPLACE INTO ${spec.name} (${columns.join(", ")})
         VALUES (${columns.map(() => "?").join(", ")})`,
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
