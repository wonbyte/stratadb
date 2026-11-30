/**
 * The change log of one shard: a complete, ordered record of every row
 * change, from which the shard's data can be rebuilt.
 *
 * How it is captured
 *  SQLite triggers on every data table append one row to `changelog` for
 *  each insert, update and delete. A trigger runs inside the transaction of
 *  the statement that fired it, so a change and its log record commit or
 *  roll back together. No code path can change data without logging it,
 *  because the logging is not in the code paths at all.
 *
 * What a record holds
 *  The log sequence number (LSN), the table, and either the full new row
 *  ("put") or the primary key of a deleted row ("del"). Full rows make
 *  every record idempotent: applying it twice, or on top of a newer copy of
 *  the same row that a later record then overwrites, ends in the same
 *  state. Backups rely on that (see backup.ts).
 *
 * Ordering
 *  LSNs come from an AUTOINCREMENT column: strictly increasing, never
 *  reused, and gap-free (the counter is itself transactional, so a rollback
 *  takes its increment back). A reader can therefore detect a missing
 *  record. The timestamp on each record is for operators choosing a restore
 *  point; nothing is ordered by it.
 *
 * There must never be an `await` in this module.
 */

import type { Migration } from "./migrations";

/** The columns and primary key of one logged table. */
export interface TableSpec {
  readonly name: string;
  /** Every column, in the order row images list them. */
  readonly columns: readonly string[];
  /** The primary key columns, in key order. */
  readonly primaryKey: readonly string[];
}

/**
 * Every table whose contents make up the shard's data. The single source
 * of truth for the triggers, for snapshots and for replay. A new data table
 * must be added here (and get triggers in its migration), or it would be
 * silently missing from backups; a test compares this list with the schema.
 */
export const LOGGED_TABLES: readonly TableSpec[] = [
  {
    name: "slots",
    columns: ["slot", "state", "map_version"],
    primaryKey: ["slot"],
  },
  {
    name: "kv_versions",
    columns: [
      "key",
      "seq",
      "slot",
      "value",
      "written_at",
      "superseded_seq",
      "superseded_at",
    ],
    primaryKey: ["key", "seq"],
  },
  {
    name: "kv_slots",
    columns: ["slot", "seq", "snapshot_floor"],
    primaryKey: ["slot"],
  },
  {
    name: "kv_commits",
    columns: ["slot", "idempotency_key", "fingerprint", "seq", "expires_at"],
    primaryKey: ["slot", "idempotency_key"],
  },
  {
    name: "accounts",
    columns: ["account_id", "slot", "kind", "balance", "version"],
    primaryKey: ["account_id"],
  },
  {
    name: "entries",
    columns: [
      "account_id",
      "version",
      "slot",
      "transfer_id",
      "counterparty",
      "amount",
      "balance_after",
    ],
    primaryKey: ["account_id", "version"],
  },
  {
    name: "holds",
    columns: [
      "account_id",
      "transfer_id",
      "slot",
      "counterparty",
      "amount",
      "check_at",
      "attempt",
    ],
    primaryKey: ["account_id", "transfer_id"],
  },
];

/**
 * The columns of `holds` when shard migration 5 first created its triggers,
 * before `attempt` existed. Frozen, because a shipped migration must create
 * exactly what it created the first time; migration 6 then rebuilds the
 * triggers for the current columns (see {@link retriggerStatements}).
 */
const HOLDS_COLUMNS_AT_MIGRATION_5: readonly string[] = [
  "account_id",
  "transfer_id",
  "slot",
  "counterparty",
  "amount",
  "check_at",
];

/** LOGGED_TABLES exactly as shard migration 5 saw it. */
const LOGGED_TABLES_AT_MIGRATION_5: readonly TableSpec[] = LOGGED_TABLES.map(
  (spec) =>
    spec.name === "holds"
      ? { ...spec, columns: HOLDS_COLUMNS_AT_MIGRATION_5 }
      : spec,
);

/** A value SQLite can hand back for the column types this schema uses. */
export type ColumnValue = string | number | null;

/** One change, as stored in the log and in R2. */
export interface ChangeRecord {
  readonly lsn: number;
  /** Milliseconds since the epoch when the change committed. For humans. */
  readonly at: number;
  readonly table: string;
  readonly op: "put" | "del";
  /** The full row for "put"; the primary key values for "del". */
  readonly row: readonly ColumnValue[];
}

/** One row of a table, for snapshots. */
export interface TableRow {
  readonly table: string;
  readonly row: readonly ColumnValue[];
}

function jsonArrayOf(
  prefix: "NEW" | "OLD",
  columns: readonly string[],
): string {
  return `json_array(${columns.map((column) => `${prefix}.${column}`).join(", ")})`;
}

/** The three triggers that log every change to one table. */
function triggersFor(spec: TableSpec): string[] {
  const log = (op: "put" | "del", image: string): string =>
    `INSERT INTO changelog (at, tbl, op, row)
       VALUES (CAST(unixepoch('subsec') * 1000 AS INTEGER), '${spec.name}', '${op}', ${image});`;
  const put = log("put", jsonArrayOf("NEW", spec.columns));
  const del = log("del", jsonArrayOf("OLD", spec.primaryKey));
  // The code never changes a primary key. If an UPDATE ever did, the old
  // row would need a "del" record too; the test suite guards the schema.
  return [
    `CREATE TRIGGER ${spec.name}_log_insert AFTER INSERT ON ${spec.name} BEGIN ${put} END`,
    `CREATE TRIGGER ${spec.name}_log_update AFTER UPDATE ON ${spec.name} BEGIN ${put} END`,
    `CREATE TRIGGER ${spec.name}_log_delete AFTER DELETE ON ${spec.name} BEGIN ${del} END`,
  ];
}

/** Schema of the change log, its triggers and the backup bookkeeping. */
export const CHANGELOG_MIGRATION_STATEMENTS: Migration["statements"] = [
  `CREATE TABLE changelog (
     lsn INTEGER PRIMARY KEY AUTOINCREMENT,
     at INTEGER NOT NULL,
     tbl TEXT NOT NULL,
     op TEXT NOT NULL CHECK (op IN ('put', 'del')),
     row TEXT NOT NULL
   )`,
  // Exactly one row. `shipped_lsn`: every record up to it is in R2.
  // `snapshot_lsn`: the LSN up to which the newest complete snapshot plus
  // the log are sufficient.
  `CREATE TABLE backup_state (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     shipped_lsn INTEGER NOT NULL,
     snapshot_lsn INTEGER NOT NULL
   )`,
  "INSERT INTO backup_state (id, shipped_lsn, snapshot_lsn) VALUES (1, 0, 0)",
  ...LOGGED_TABLES_AT_MIGRATION_5.flatMap(triggersFor),
];

/**
 * Drops and recreates the change-log triggers of one table, for a migration
 * that has just added a column to it: the triggers list columns
 * explicitly, so without this the new column would be missing from every
 * logged row image, and from every backup.
 */
export function retriggerStatements(table: string): string[] {
  const spec = specOf(table);
  return [
    `DROP TRIGGER ${spec.name}_log_insert`,
    `DROP TRIGGER ${spec.name}_log_update`,
    `DROP TRIGGER ${spec.name}_log_delete`,
    ...triggersFor(spec),
  ];
}

/** Returns the LSN of the newest change ever logged; 0 for none. */
export function currentLsn(sql: SqlStorage): number {
  // sqlite_sequence remembers the last AUTOINCREMENT value even after the
  // rows themselves were shipped and deleted.
  return (
    sql
      .exec<{
        seq: number;
      }>("SELECT seq FROM sqlite_sequence WHERE name = 'changelog'")
      .toArray()[0]?.seq ?? 0
  );
}

/** Where shipping and snapshots stand. */
export interface BackupState {
  readonly shippedLsn: number;
  readonly snapshotLsn: number;
  /** When the newest snapshot completed, in milliseconds; 0 for never. */
  readonly snapshotAt: number;
}

/** Reads the backup bookkeeping row. */
export function readBackupState(sql: SqlStorage): BackupState {
  const row = sql
    .exec<{
      shipped_lsn: number;
      snapshot_lsn: number;
      snapshot_at: number;
    }>("SELECT shipped_lsn, snapshot_lsn, snapshot_at FROM backup_state")
    .one();
  return {
    shippedLsn: row.shipped_lsn,
    snapshotLsn: row.snapshot_lsn,
    snapshotAt: row.snapshot_at,
  };
}

/**
 * Records that a snapshot covering everything up to `lsn` completed at
 * `at` (milliseconds; used only to space snapshots out in time).
 */
export function recordSnapshot(sql: SqlStorage, lsn: number, at: number): void {
  sql.exec(
    `UPDATE backup_state
     SET snapshot_lsn = MAX(snapshot_lsn, ?), snapshot_at = MAX(snapshot_at, ?)`,
    lsn,
    at,
  );
}

/** Adds the time of the newest snapshot to the backup bookkeeping. */
export const SNAPSHOT_TIME_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE backup_state ADD COLUMN snapshot_at INTEGER NOT NULL DEFAULT 0",
];

/**
 * Reads the oldest unshipped records, up to a row and a byte budget.
 * Records leave the table only after R2 has them (see {@link markShipped}).
 */
export function readUnshipped(
  sql: SqlStorage,
  maxRows: number,
  maxBytes: number,
): ChangeRecord[] {
  const records: ChangeRecord[] = [];
  let bytes = 0;
  // Stopping early is safe: no await happens while the cursor is open.
  for (const row of sql.exec<{
    lsn: number;
    at: number;
    tbl: string;
    op: string;
    row: string;
  }>(
    "SELECT lsn, at, tbl, op, row FROM changelog ORDER BY lsn LIMIT ?",
    maxRows,
  )) {
    if (records.length > 0 && bytes + row.row.length > maxBytes) {
      break;
    }
    bytes += row.row.length;
    records.push({
      lsn: row.lsn,
      at: row.at,
      table: row.tbl,
      op: row.op === "del" ? "del" : "put",
      // Written by the triggers as a JSON array of column values.
      row: JSON.parse(row.row) as ColumnValue[],
    });
  }
  return records;
}

/**
 * Drops records up to `lsn` now that they are safely in R2, and remembers
 * how far shipping got. One synchronous step, so the two cannot disagree.
 */
export function markShipped(sql: SqlStorage, lsn: number): void {
  sql.exec("DELETE FROM changelog WHERE lsn <= ?", lsn);
  sql.exec("UPDATE backup_state SET shipped_lsn = MAX(shipped_lsn, ?)", lsn);
}

/** How many records are waiting to be shipped. */
export function unshippedCount(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM changelog").one().n;
}

function specOf(table: string): TableSpec {
  const spec = LOGGED_TABLES.find((candidate) => candidate.name === table);
  if (spec === undefined) {
    throw new Error(`backup refers to unknown table ${table}`);
  }
  return spec;
}

function placeholders(count: number): string {
  return new Array<string>(count).fill("?").join(", ");
}

/** Writes one full row, replacing any row with the same primary key. */
export function applyRow(sql: SqlStorage, row: TableRow): void {
  const spec = specOf(row.table);
  if (row.row.length !== spec.columns.length) {
    throw new Error(
      `row image for ${row.table} has the wrong number of columns`,
    );
  }
  sql.exec(
    `INSERT OR REPLACE INTO ${spec.name} (${spec.columns.join(", ")})
     VALUES (${placeholders(spec.columns.length)})`,
    ...row.row,
  );
}

/** Applies one change record. Idempotent. */
export function applyChange(sql: SqlStorage, record: ChangeRecord): void {
  if (record.op === "put") {
    applyRow(sql, record);
    return;
  }
  const spec = specOf(record.table);
  if (record.row.length !== spec.primaryKey.length) {
    throw new Error(
      `delete image for ${record.table} has the wrong key length`,
    );
  }
  sql.exec(
    `DELETE FROM ${spec.name}
     WHERE ${spec.primaryKey.map((column) => `${column} = ?`).join(" AND ")}`,
    ...record.row,
  );
}

/** One page of a table dump. */
export interface TablePage {
  readonly rows: readonly (readonly ColumnValue[])[];
  /** Primary key of the last row, to continue after; null when exhausted. */
  readonly next: readonly ColumnValue[] | null;
}

/**
 * Reads up to `maxRows` rows of a table in primary-key order, starting
 * after `after` (null for the beginning), within a byte budget.
 */
export function dumpTablePage(
  sql: SqlStorage,
  spec: TableSpec,
  after: readonly ColumnValue[] | null,
  maxRows: number,
  maxBytes: number,
): TablePage {
  const key = spec.primaryKey.join(", ");
  const where =
    after === null
      ? ""
      : `WHERE (${key}) > (${placeholders(spec.primaryKey.length)})`;
  const rows: ColumnValue[][] = [];
  let bytes = 0;
  let exhausted = true;
  for (const row of sql
    .exec(
      `SELECT ${spec.columns.join(", ")} FROM ${spec.name} ${where}
       ORDER BY ${key} LIMIT ?`,
      ...(after ?? []),
      maxRows + 1,
    )
    .raw()) {
    if (rows.length === maxRows || (rows.length > 0 && bytes >= maxBytes)) {
      exhausted = false;
      break;
    }
    // The schema only uses TEXT and INTEGER columns.
    const values = row as ColumnValue[];
    rows.push(values);
    for (const value of values) {
      bytes += typeof value === "string" ? value.length : 8;
    }
  }
  const last = rows.at(-1);
  if (exhausted || last === undefined) {
    return { rows, next: null };
  }
  const keyIndexes = spec.primaryKey.map((column) =>
    spec.columns.indexOf(column),
  );
  // Safe: every index comes from a column that is in the row.
  return { rows, next: keyIndexes.map((index) => last[index] as ColumnValue) };
}

/** A fingerprint of one table's contents. */
export interface TableDigest {
  readonly rows: number;
  /** 64 bits of hash over every row, in primary-key order, as hex. */
  readonly hash: string;
}

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
/** A second, independent seed, to get 64 bits out of two 32-bit hashes. */
const SECOND_SEED = 0x9747b28c;

/**
 * Fingerprints every logged table, to check that a rebuilt shard matches
 * its source. Synchronous on purpose: computed in one go, it describes one
 * consistent state even on a busy shard.
 */
export function digestTables(sql: SqlStorage): Record<string, TableDigest> {
  const digests: Record<string, TableDigest> = {};
  for (const spec of LOGGED_TABLES) {
    let rows = 0;
    let first = FNV_OFFSET_BASIS;
    let second = SECOND_SEED;
    for (const row of sql
      .exec(
        `SELECT ${spec.columns.join(", ")} FROM ${spec.name}
         ORDER BY ${spec.primaryKey.join(", ")}`,
      )
      .raw()) {
      rows += 1;
      const text = JSON.stringify(row);
      for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        first = Math.imul(first ^ code, FNV_PRIME) >>> 0;
        second = Math.imul(second ^ code, FNV_PRIME) >>> 0;
        second = (second ^ (second >>> 13)) >>> 0;
      }
    }
    digests[spec.name] = {
      rows,
      hash:
        first.toString(16).padStart(8, "0") +
        second.toString(16).padStart(8, "0"),
    };
  }
  return digests;
}
