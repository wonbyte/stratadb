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
 * Transactions
 *  Every record of one SQLite transaction except the last carries
 *  `txnEnd: false` (see {@link markTransactionEnd}). A point-in-time
 *  restore stops only after a record without it, so it never applies half
 *  of a transaction (half a transfer, half a multi-key commit). Records
 *  logged before this existed have no marker and count as transactions of
 *  their own.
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

import { DomainError } from "../core/errors";
import { errorFields, log } from "../core/log";
import type { Migration } from "../core/migrations";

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
      "expires_at",
      "blob",
      "written_by",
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
    columns: [
      "slot",
      "idempotency_key",
      "fingerprint",
      "seq",
      "expires_at",
      "existed",
      "peers",
    ],
    primaryKey: ["slot", "idempotency_key"],
  },
  {
    name: "accounts",
    columns: ["account_id", "slot", "kind", "balance", "version", "created_by"],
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
      "written_by",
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
      "adopted_from",
      "written_by",
    ],
    primaryKey: ["account_id", "transfer_id"],
  },
  {
    name: "kv_parts",
    columns: [
      "txn_id",
      "slot",
      "attempt",
      "fingerprint",
      "check_at",
      "peers",
      "adopted_from",
      "written_by",
    ],
    primaryKey: ["txn_id", "slot"],
  },
  {
    name: "kv_locks",
    columns: ["key", "txn_id", "slot", "mode", "value", "expires_at"],
    primaryKey: ["key", "txn_id"],
  },
  {
    name: "lost_legs",
    columns: ["account_id", "transfer_id", "slot", "attempt", "expires_at"],
    primaryKey: ["account_id", "transfer_id"],
  },
  {
    name: "leases",
    columns: [
      "name",
      "slot",
      "holder",
      "token",
      "expires_at",
      "acquired_at",
      "acquired_by",
    ],
    primaryKey: ["name"],
  },
  {
    name: "queue_items",
    columns: [
      "queue",
      "id",
      "slot",
      "value",
      "attempts",
      "max_attempts",
      "visible_at",
      "claim_token",
      "dead",
      "enqueued_at",
      "claimed_by",
    ],
    primaryKey: ["queue", "id"],
  },
];

/** Logged tables created after shard migration 5, by later migrations. */
const TABLES_AFTER_MIGRATION_5: ReadonlySet<string> = new Set([
  "kv_parts",
  "kv_locks",
  "lost_legs",
  "leases",
  "queue_items",
]);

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

/** The columns of `kv_commits` before shard migration 10 added `existed`. */
const KV_COMMITS_COLUMNS_AT_MIGRATION_5: readonly string[] = [
  "slot",
  "idempotency_key",
  "fingerprint",
  "seq",
  "expires_at",
];

/** The columns of `kv_versions` before shard migration 15. */
const KV_VERSIONS_COLUMNS_AT_MIGRATION_5: readonly string[] = [
  "key",
  "seq",
  "slot",
  "value",
  "written_at",
  "superseded_seq",
  "superseded_at",
];

/** The columns of `kv_commits` from shard migration 10 to 15. */
export const KV_COMMITS_COLUMNS_AT_MIGRATION_10: readonly string[] = [
  ...KV_COMMITS_COLUMNS_AT_MIGRATION_5,
  "existed",
];

/** The columns of `kv_parts` from shard migration 14 to 15. */
export const KV_PARTS_COLUMNS_AT_MIGRATION_14: readonly string[] = [
  "txn_id",
  "slot",
  "attempt",
  "fingerprint",
  "check_at",
];

/** The columns of `kv_locks` from shard migration 14 to 15. */
export const KV_LOCKS_COLUMNS_AT_MIGRATION_14: readonly string[] = [
  "key",
  "txn_id",
  "slot",
  "mode",
  "value",
];

/** The columns of `holds` from shard migration 6 on. */
export const HOLDS_COLUMNS_AT_MIGRATION_6: readonly string[] = [
  ...HOLDS_COLUMNS_AT_MIGRATION_5,
  "attempt",
];

/**
 * The columns of the tables shard migration 30 gave the client that wrote
 * a row (attribution, THREAT-MODEL.md I28), as that migration's triggers
 * list them. Frozen, as every shipped migration's.
 */
export const ATTRIBUTED_COLUMNS_AT_MIGRATION_30: Readonly<
  Record<string, readonly string[]>
> = {
  kv_versions: [
    "key",
    "seq",
    "slot",
    "value",
    "written_at",
    "superseded_seq",
    "superseded_at",
    "expires_at",
    "blob",
    "written_by",
  ],
  accounts: ["account_id", "slot", "kind", "balance", "version", "created_by"],
  entries: [
    "account_id",
    "version",
    "slot",
    "transfer_id",
    "counterparty",
    "amount",
    "balance_after",
    "written_by",
  ],
  holds: [
    "account_id",
    "transfer_id",
    "slot",
    "counterparty",
    "amount",
    "check_at",
    "attempt",
    "adopted_from",
    "written_by",
  ],
  kv_parts: [
    "txn_id",
    "slot",
    "attempt",
    "fingerprint",
    "check_at",
    "peers",
    "adopted_from",
    "written_by",
  ],
};

/** LOGGED_TABLES exactly as shard migration 5 saw it. */
const LOGGED_TABLES_AT_MIGRATION_5: readonly TableSpec[] = LOGGED_TABLES.filter(
  (spec) => !TABLES_AFTER_MIGRATION_5.has(spec.name),
).map((spec) =>
  spec.name === "holds"
    ? { ...spec, columns: HOLDS_COLUMNS_AT_MIGRATION_5 }
    : spec.name === "kv_commits"
      ? { ...spec, columns: KV_COMMITS_COLUMNS_AT_MIGRATION_5 }
      : spec.name === "kv_versions"
        ? { ...spec, columns: KV_VERSIONS_COLUMNS_AT_MIGRATION_5 }
        : spec,
);

/** A value SQLite can hand back for the column types this schema uses. */
export type ColumnValue = string | number | null;

/**
 * A logged row's column values, which the triggers write as a JSON array.
 * @throws Error if the stored text is not such an array: a corrupt log.
 */
function parseColumnValues(text: string): ColumnValue[] {
  const parsed: unknown = JSON.parse(text);
  if (
    !Array.isArray(parsed) ||
    !parsed.every(
      (value): value is ColumnValue =>
        value === null ||
        typeof value === "string" ||
        typeof value === "number",
    )
  ) {
    throw new Error("a change log row is not an array of column values");
  }
  return parsed;
}

/** One change, as stored in the log and in R2. */
export interface ChangeRecord {
  readonly lsn: number;
  /** Milliseconds since the epoch when the change committed. For humans. */
  readonly at: number;
  readonly table: string;
  readonly op: "put" | "del";
  /** The full row for "put"; the primary key values for "del". */
  readonly row: readonly ColumnValue[];
  /**
   * Present (and false) on every record of a transaction but its last.
   * Absent means this record ends a transaction.
   */
  readonly txnEnd?: false;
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
 * The triggers of a logged table, for the migration that creates it. A
 * shipped migration passes the columns the table had THEN, frozen, so a
 * later column added to LOGGED_TABLES cannot change what it creates.
 */
export function triggerStatements(
  table: string,
  columns: readonly string[] = specOf(table).columns,
): string[] {
  return triggersFor({ ...specOf(table), columns });
}

/**
 * Drops and recreates the change-log triggers of one table, for a migration
 * that has just added a column to it: the triggers list columns
 * explicitly, so without this the new column would be missing from every
 * logged row image, and from every backup.
 */
export function retriggerStatements(
  table: string,
  columns: readonly string[] = specOf(table).columns,
): string[] {
  const spec = { ...specOf(table), columns };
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
  /**
   * The shard this one was rebuilt from, or null for a live shard. A
   * rebuilt copy is inert: it ships nothing to R2 and settles no holds.
   */
  readonly restoredFrom: string | null;
  /** The source LSN the copy corresponds to; null until it is complete. */
  readonly restoredLsn: number | null;
  /**
   * Whether a finished copy has been changed since (trimmed or settled by
   * a cluster restore): it then no longer matches its source at any LSN,
   * so it cannot be replayed further.
   */
  readonly restoreChanged: boolean;
  /**
   * For a finished copy: when, in milliseconds, its source replaced the
   * state the copy holds (the time of the source's first change after the
   * restore point; the time of the restore when the source had not
   * replaced it in R2 by then). The age of the oldest large value the copy
   * may refer to that its source no longer does: such a value's R2 object
   * is deleted BLOB_GRACE_MS (src/kv/kv.ts) after it was replaced, so a
   * copy is promoted only while this is recent (src/shard/promotion.ts
   * `staleCopyRefusal`). Null otherwise, and on a copy restored by code
   * from before it was recorded.
   */
  readonly restoredReplacedAt: number | null;
}

/** Reads the backup bookkeeping row. */
export function readBackupState(sql: SqlStorage): BackupState {
  const row = sql
    .exec<{
      shipped_lsn: number;
      snapshot_lsn: number;
      snapshot_at: number;
      restored_from: string | null;
      restored_lsn: number | null;
      restore_done: number;
      restored_replaced_at: number | null;
    }>(
      `SELECT shipped_lsn, snapshot_lsn, snapshot_at, restored_from,
              restored_lsn, restore_done, restored_replaced_at
       FROM backup_state`,
    )
    .one();
  return {
    shippedLsn: row.shipped_lsn,
    snapshotLsn: row.snapshot_lsn,
    snapshotAt: row.snapshot_at,
    restoredFrom: row.restored_from,
    restoredLsn: row.restore_done >= 1 ? row.restored_lsn : null,
    restoreChanged: row.restore_done === 2,
    restoredReplacedAt:
      row.restore_done >= 1 ? (row.restored_replaced_at ?? null) : null,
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

/**
 * Marks transaction boundaries in the log (see the module comment).
 * Existing records predate the marker and each count as a whole
 * transaction, hence the default.
 */
export const CHANGELOG_TXN_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE changelog ADD COLUMN txn_end INTEGER NOT NULL DEFAULT 1",
];

/**
 * Remembers whether this shard is a copy rebuilt from a backup, from which
 * source, as of which source LSN, and whether that rebuild finished.
 */
export const RESTORE_STATE_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE backup_state ADD COLUMN restored_from TEXT",
  "ALTER TABLE backup_state ADD COLUMN restored_lsn INTEGER",
  "ALTER TABLE backup_state ADD COLUMN restore_done INTEGER NOT NULL DEFAULT 0",
];

/**
 * Remembers, for a restored copy, when its source replaced the state the
 * copy holds (see {@link BackupState.restoredReplacedAt}). Null on a live
 * shard, while a restore runs, and on a copy restored by code from before
 * the column, which is not known to be safe to promote.
 *
 * Expand-only. Code from before it ignores the column; a promotion clears
 * it, and a restore sets it afresh.
 */
export const RESTORE_REPLACED_AT_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE backup_state ADD COLUMN restored_replaced_at INTEGER",
];

/**
 * Called at the end of every write transaction with the LSN from before
 * it: marks every record the transaction logged, except the last, as not
 * ending it. Must run inside that same transaction.
 */
export function markTransactionEnd(sql: SqlStorage, before: number): void {
  const after = currentLsn(sql);
  if (after - before > 1) {
    sql.exec(
      "UPDATE changelog SET txn_end = 0 WHERE lsn > ? AND lsn < ?",
      before,
      after,
    );
  }
}

/** Adds the time of the newest snapshot to the backup bookkeeping. */
export const SNAPSHOT_TIME_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE backup_state ADD COLUMN snapshot_at INTEGER NOT NULL DEFAULT 0",
];

/**
 * Reads the oldest records after `afterLsn`, in LSN order, up to a row and
 * a byte budget (at least one record is read whatever its size).
 */
export function readLogAfter(
  sql: SqlStorage,
  afterLsn: number,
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
    txn_end: number;
  }>(
    `SELECT lsn, at, tbl, op, row, txn_end FROM changelog
     WHERE lsn > ? ORDER BY lsn LIMIT ?`,
    afterLsn,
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
      row: parseColumnValues(row.row),
      ...(row.txn_end === 0 ? { txnEnd: false as const } : {}),
    });
  }
  return records;
}

/**
 * Reads the oldest unshipped records, up to a row and a byte budget.
 * Records leave the table only after R2 has them (see {@link markShipped}),
 * and, while the export is on, after the export stream has them too
 * (export.ts): records at or below `shipped_lsn` can still be in the table,
 * and are skipped here.
 */
export function readUnshipped(
  sql: SqlStorage,
  maxRows: number,
  maxBytes: number,
): ChangeRecord[] {
  return readLogAfter(sql, readBackupState(sql).shippedLsn, maxRows, maxBytes);
}

/**
 * Drops the records every reader of the log is done with: those R2 has
 * (`shipped_lsn`) and, while each is on, the export stream has too
 * (`exported_lsn`, export.ts), the changes queue (`pushed_lsn`, push.ts)
 * and the search index (`indexed_lsn`, search-index.ts). A reader that is
 * off holds nothing back. Synchronous.
 */
export function truncateLog(sql: SqlStorage): void {
  sql.exec(
    `DELETE FROM changelog WHERE lsn <= (
       SELECT MIN(
                CASE WHEN e.active = 1
                     THEN MIN(b.shipped_lsn, e.exported_lsn)
                     ELSE b.shipped_lsn END,
                CASE WHEN p.active = 1 THEN p.pushed_lsn ELSE b.shipped_lsn END,
                CASE WHEN s.active = 1 THEN s.indexed_lsn ELSE b.shipped_lsn END)
       FROM backup_state AS b, export_state AS e, push_state AS p,
            search_state AS s)`,
  );
}

/**
 * Remembers that every record up to `lsn` is safely in R2, and drops the
 * records no reader needs any more (see {@link truncateLog}). One
 * synchronous step, so the two cannot disagree.
 */
export function markShipped(sql: SqlStorage, lsn: number): void {
  sql.exec("UPDATE backup_state SET shipped_lsn = MAX(shipped_lsn, ?)", lsn);
  truncateLog(sql);
}

/** Whether any record is waiting to be shipped: one index step. */
export function hasUnshipped(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        `SELECT 1 FROM changelog
         WHERE lsn > (SELECT shipped_lsn FROM backup_state) LIMIT 1`,
      )
      .toArray().length > 0
  );
}

/** How many records are waiting to be shipped. */
export function unshippedCount(sql: SqlStorage): number {
  return sql
    .exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM changelog
       WHERE lsn > (SELECT shipped_lsn FROM backup_state)`,
    )
    .one().n;
}

function specOf(table: string): TableSpec {
  const spec = LOGGED_TABLES.find((candidate) => candidate.name === table);
  if (spec === undefined) {
    throw new DomainError(
      "backup_incomplete",
      `the backup refers to unknown table ${table}`,
    );
  }
  return spec;
}

function placeholders(count: number): string {
  return new Array<string>(count).fill("?").join(", ");
}

/**
 * Writes one full row, replacing any row with the same primary key.
 *
 * A row image from before a column was added (an old snapshot or log
 * record) has fewer values; the missing trailing columns get their
 * schema defaults, exactly as the migration that added them gave them to
 * the rows that existed then.
 *
 * @throws DomainError `backup_incomplete` for an image that cannot be
 *   applied (more values than columns, or a missing column with no default).
 */
export function applyRow(sql: SqlStorage, row: TableRow): void {
  const spec = specOf(row.table);
  if (row.row.length > spec.columns.length || row.row.length === 0) {
    throw new DomainError(
      "backup_incomplete",
      `a row image for ${row.table} has ${row.row.length} values; the table has ${spec.columns.length} columns`,
    );
  }
  const columns = spec.columns.slice(0, row.row.length);
  try {
    sql.exec(
      `INSERT OR REPLACE INTO ${spec.name} (${columns.join(", ")})
       VALUES (${placeholders(columns.length)})`,
      ...row.row,
    );
  } catch (error) {
    // The SQLite error names the schema: logged, not handed to the caller.
    log("error", "row image not applied", {
      table: row.table,
      ...errorFields(error),
    });
    throw new DomainError(
      "backup_incomplete",
      `a row image for ${row.table} could not be applied`,
    );
  }
}

/** Applies one change record. Idempotent. */
export function applyChange(sql: SqlStorage, record: ChangeRecord): void {
  if (record.op === "put") {
    applyRow(sql, record);
    return;
  }
  if (record.op !== "del") {
    throw new DomainError(
      "backup_incomplete",
      `change record at LSN ${record.lsn} has unknown op ${String(record.op)}`,
    );
  }
  const spec = specOf(record.table);
  if (record.row.length !== spec.primaryKey.length) {
    throw new DomainError(
      "backup_incomplete",
      `a delete image for ${record.table} has the wrong key length`,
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
  table: TableSpec,
  after: readonly ColumnValue[] | null,
  maxRows: number,
  maxBytes: number,
): TablePage {
  // The module's own spec of that name, not whatever the caller built: its
  // names become SQL text.
  const spec = specOf(table.name);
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
