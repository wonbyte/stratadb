/**
 * The opt-in export of committed data changes to a Basin Pipelines stream.
 *
 * Off by default
 *  The export runs only when the Worker has a pipeline binding named
 *  `EXPORT` (cloudflare.config.ts has a commented example). Without one nothing
 *  here runs, nothing is kept for it, and it costs nothing.
 *
 * Where records come from
 *  The change log (changelog.ts), the same complete, ordered record of
 *  every row change that is shipped to R2 for backups. The export keeps a
 *  cursor of its own, `exported_lsn`, independent of `shipped_lsn`: the
 *  shard's alarm reads the records above it in bounded batches, turns the
 *  data tables' rows into export records, sends each batch, and only after
 *  the send has succeeded advances the cursor, in a synchronous step of its
 *  own. While the export is on, the log keeps every record above
 *  `min(shipped_lsn, exported_lsn)` (changelog.ts `truncateLog`).
 *
 * Delivery
 *  At least once: a send that succeeded but whose cursor update was lost
 *  (an eviction in between) is sent again. Every record carries a natural
 *  key to drop the repeats by (see {@link ExportRecord}).
 *
 * What is exported
 *  New rows and new row versions of `kv_versions`, `accounts` and
 *  `entries`. Everything else in the log is internal state (slot
 *  ownership, idempotency records, locks and parts of transactions in
 *  progress, holds of transfers not yet decided, tombstones of lost legs)
 *  and is skipped. So is every physical removal of a row ("del" in the
 *  log): garbage collection of superseded or expired versions, and the
 *  removal of a slot's rows after it moved to another shard, are storage
 *  housekeeping, not changes to the data. A key-value delete is a new
 *  version without a value, exported as `op: "del"`. Two kinds of "put"
 *  are skipped too, so that each version is exported once, by the shard
 *  that committed it:
 *   - a version being superseded, logged again with its `superseded_seq`
 *     set: the version itself is unchanged (see {@link toExportRecord});
 *   - the rows a shard receives when a slot moves to it (slot-data.ts
 *     `importSlotPage`): every one of them was exported by the shard that
 *     committed it. The import's own transaction records its LSN range
 *     ({@link recordImport}), and the export passes over the range
 *     without sending it. A transaction runs synchronously, so nothing
 *     but the import is logged in its range: no commit can be skipped.
 *
 * Promotions
 *  Promoting a restored copy discards what its source committed after the
 *  restore point, which the stream has already, and the copy's new
 *  history reuses those natural keys (ledger versions carry on from the
 *  restore point). So the source, as it gives up a slot to the copy
 *  (Shard.purgeAfterPromotion), records a `superseded` marker
 *  ({@link PromotionMarkerRecord}) at an LSN above every record of that
 *  slot it logged before the fence; a consumer drops its records of the
 *  slot (of every slot in a cluster promotion) between the restore point
 *  and the marker. The copy records a `promoted` marker as it takes over.
 *  Markers wait in `export_markers` and go with the batch that reaches
 *  their LSN. What a cluster restore's settling changed on a copy, which
 *  no source exported, stays in the copy's log, and its export starts
 *  with it ({@link startPromotedExport}).
 *
 * Keeping up
 *  Each alarm run exports up to twice what it ships to R2, in records and
 *  in bytes (EXPORT_RECORDS_PER_ALARM), and when it stops with records
 *  left the alarm comes back at once rather than after the shipping
 *  delay: a stream that takes every send keeps up with the busiest shard.
 *
 * Never in the way of a commit
 *  Only the alarm exports, after the commit it describes. A stream that
 *  refuses records (its last send failed) keeps them in the log, up to
 *  EXPORT_BACKLOG_MAX_RECORDS records, or EXPORT_BACKLOG_MAX_BYTES bytes,
 *  that R2 already has; past that the export skips ahead and logs the
 *  range it skipped, which the R2 backup log still holds, so that a
 *  broken stream cannot fill the shard's storage. A stream that takes
 *  every send is never skipped for, however far behind it is.
 *
 * Data residency
 *  Basin Pipelines makes no promise about where a stream keeps records or
 *  where a pipeline processes them. So while a jurisdiction is set
 *  (`JURISDICTION`, residency.ts) the export is refused unless the
 *  operator also sets `EXPORT_LEAVES_JURISDICTION` to the same value,
 *  saying that the exported data may leave it ({@link exportRefusal}).
 *
 * There must never be an `await` in this module but the one on the send.
 */

import {
  currentLsn,
  readLogAfter,
  truncateLog,
  type ChangeRecord,
  type ColumnValue,
} from "./changelog";
import { parseJurisdiction } from "../core/jurisdiction";

/** What the export needs of a pipeline binding (`cloudflare:pipelines`). */
export interface ExportSink {
  send(records: ExportRecord[]): Promise<void>;
}

/** The version of the record schema below; bumped on any breaking change. */
export const EXPORT_SCHEMA_VERSION = 1;

/** Fields every export record has. */
type ExportRecordBase = {
  /** The schema version, {@link EXPORT_SCHEMA_VERSION}. */
  readonly v: number;
  /** The name of the shard that logged the change. */
  readonly shard: string;
  /** Its log sequence number there. `(shard, lsn)` names one change. */
  readonly lsn: number;
  /**
   * When the shard logged the change (its transaction committed), in
   * milliseconds since the epoch. Orders nothing. A record delivered twice
   * carries the same `at`; a copy of the same natural key from another
   * change (a version exported by code from before the skips described in
   * the module comment) carries its own: deduplicate by the natural key.
   */
  readonly at: number;
};

/**
 * One version of one key. Natural key: `(key, seq)`. `op` is "del" for a
 * delete (a version without a value). A large value (stored in R2) has
 * `blob: true` and a null `value`: the value itself is not exported.
 */
export type KvExportRecord = ExportRecordBase & {
  readonly tbl: "kv_versions";
  readonly op: "put" | "del";
  readonly key: string;
  readonly seq: number;
  readonly slot: number;
  readonly value: string | null;
  readonly written_at: number;
  readonly expires_at: number | null;
  readonly blob: boolean;
  /**
   * The client that wrote the version (attribution); null for one written
   * before it was recorded. Added without a schema version change: a
   * consumer that does not know it ignores it.
   */
  readonly written_by: string | null;
};

/** One version of an account's balance. Natural key: `(account_id, version)`. */
export type AccountExportRecord = ExportRecordBase & {
  readonly tbl: "accounts";
  readonly op: "put";
  readonly account_id: string;
  readonly slot: number;
  readonly kind: string;
  readonly balance: number;
  readonly version: number;
  /** The client that opened the account; null when not recorded. */
  readonly created_by: string | null;
};

/** One ledger entry. Natural key: `(account_id, version)`. */
export type EntryExportRecord = ExportRecordBase & {
  readonly tbl: "entries";
  readonly op: "put";
  readonly account_id: string;
  readonly version: number;
  readonly slot: number;
  readonly transfer_id: string;
  readonly counterparty: string;
  readonly amount: number;
  readonly balance_after: number;
  /** The client that sent the transfer; null when not recorded. */
  readonly written_by: string | null;
};

/**
 * A marker of a promotion (see the module comment, "Promotions"), not a
 * change to the data. `superseded`, on the stream of the shard `source`:
 * its records of `slot` (of every slot when null) with an LSN above
 * `restored_lsn` and at or below this record's `lsn` are history the
 * promotion discarded; a consumer drops them. `promoted`, on the stream of
 * the copy `copy` (= `shard`), when it took over: says which source and
 * which restore point its history continues; `slot` is null. Natural key:
 * `(tbl, promotion, shard, slot)`.
 */
export type PromotionMarkerRecord = ExportRecordBase & {
  readonly tbl: "superseded" | "promoted";
  readonly op: "put";
  /** The promotion's id. */
  readonly promotion: string;
  /** The shard the copy was restored from. */
  readonly source: string;
  /** The restored copy that took over. */
  readonly copy: string;
  /** The LSN of `source` the copy was restored to. */
  readonly restored_lsn: number;
  readonly slot: number | null;
};

/** One record of the export stream. */
export type ExportRecord =
  | KvExportRecord
  | AccountExportRecord
  | EntryExportRecord
  | PromotionMarkerRecord;

/** The tables whose rows are exported. */
export const EXPORTED_TABLES: readonly string[] = [
  "kv_versions",
  "accounts",
  "entries",
];

/** Change records read per batch, and their row images' bytes. */
export const EXPORT_BATCH_RECORDS = 500;
/**
 * Well under the stream's 5 MB per request: a key-value record repeats its
 * value (at most 64 KiB) and adds a few hundred bytes of fields.
 */
export const EXPORT_BATCH_BYTES = 1024 * 1024;
/**
 * Change records one alarm run exports at most (with
 * EXPORT_MAX_BATCHES_PER_ALARM), before the alarm comes back at once for
 * the rest. Twice what one run ships to R2 (SHIP_SEGMENTS_PER_ALARM
 * segments of LOG_SEGMENT_ROWS records or BACKUP_OBJECT_BYTES,
 * src/shard/shard.ts and src/backup/backup.ts), in records and in bytes:
 * a healthy stream keeps up with shipping however busy the shard, and
 * catches up after an outage.
 */
export const EXPORT_RECORDS_PER_ALARM = 16_000;
/** Batches one alarm run sends at most: 64 batches of up to 1 MiB. */
export const EXPORT_MAX_BATCHES_PER_ALARM = 64;
/**
 * Records R2 already has but the stream does not, above which the export
 * logs an error on every run (counts only).
 */
export const EXPORT_BACKLOG_ALERT_RECORDS = 10_000;
/**
 * ...and above which, while the stream refuses records (the last send
 * failed), it gives them up: it skips ahead to `shipped_lsn` and logs the
 * range skipped, so that a stream that refuses records for days cannot
 * fill the shard. The R2 log segments of that range still hold every
 * record. A stream that takes every send is never skipped for: the
 * export keeps up with shipping (EXPORT_RECORDS_PER_ALARM).
 */
export const EXPORT_BACKLOG_MAX_RECORDS = 200_000;
/**
 * The same bound in the bytes of the records' row images, so that large
 * values (up to 64 KiB each) cannot make the records kept for a failing
 * stream take more than a small part of a Durable Object's storage.
 */
export const EXPORT_BACKLOG_MAX_BYTES = 256 * 1024 * 1024;

/**
 * The export's own bookkeeping, one row. Not a logged table: it describes
 * the export, it is not data.
 *
 *  - `active`: whether the export is on (the alarm sets it from whether the
 *    binding is configured). While it is, the log keeps what the stream has
 *    not taken yet.
 *  - `exported_lsn`: every record up to it has been sent, or skipped.
 *
 * Expand-only. Code from before it ignores the table, and truncates the
 * log as far as R2 has it; if it runs (a rollback) while the export is on,
 * it ships the records the export kept to R2 a second time (a restore
 * skips records it has seen), and the export, back on the new code, finds
 * the gap and reports it (see {@link exportBatch}).
 */
export const EXPORT_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE export_state (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     exported_lsn INTEGER NOT NULL,
     active INTEGER NOT NULL
   )`,
  "INSERT INTO export_state (id, exported_lsn, active) VALUES (1, 0, 0)",
];

/**
 * The LSN ranges of slot-move imports the export passes over without
 * sending them (see the module comment), one row per range, coalesced
 * when one import transaction follows another directly. Kept only while
 * the export is on, and only above its cursor. Not a logged table.
 *
 * Expand-only. Code from before it ignores the table, and exports an
 * import's rows again, as it always did.
 */
export const EXPORT_IMPORTS_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE export_imports (
     from_lsn INTEGER PRIMARY KEY,
     to_lsn INTEGER NOT NULL
   )`,
];

/**
 * Promotion markers waiting to be sent (see {@link PromotionMarkerRecord}),
 * each at the LSN it was recorded at: the export sends it with the batch
 * that reaches that LSN, and deletes it once sent. Kept only while the
 * export is on. Not a logged table: a marker describes the stream, not
 * the data.
 *
 * Expand-only. Code from before it ignores the table: it sends no
 * markers, and leaves those recorded here unsent.
 */
export const EXPORT_MARKERS_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE export_markers (
     id INTEGER PRIMARY KEY,
     lsn INTEGER NOT NULL,
     at INTEGER NOT NULL,
     record TEXT NOT NULL
   )`,
];

/** What a promotion marker says (see {@link PromotionMarkerRecord}). */
export type PromotionMarker = Pick<
  PromotionMarkerRecord,
  "tbl" | "promotion" | "source" | "copy" | "restored_lsn" | "slot"
>;

/**
 * Records a promotion marker at the current LSN, to be sent with the
 * records up to it. Does nothing while the export is off (nothing kept
 * for it then). Synchronous: run it in the transaction the marker
 * describes, after its writes.
 */
export function recordMarker(
  sql: SqlStorage,
  marker: PromotionMarker,
  now: number,
): void {
  if (!readExportState(sql).active) {
    return;
  }
  sql.exec(
    "INSERT INTO export_markers (lsn, at, record) VALUES (?, ?, ?)",
    currentLsn(sql),
    now,
    JSON.stringify(marker),
  );
}

/**
 * Promoted copy, in its promotion's transaction, at its end: starts its
 * export with the change records it kept, those in `(kept, passFrom)`
 * (the cluster restore's settling, src/shard/backup-rpcs.ts
 * `onRestoredCopy`), passing over the promotion's own, from `passFrom`
 * up to the current LSN, which left the log (they are in the snapshot
 * taken next, and are internal state). Nothing kept (`kept` at or past
 * `passFrom - 1`): the export starts after the promotion. With `active`
 * false (the export may not run) it is turned off instead, forgetting
 * what was kept for it, and its cursor moved past the promotion. Never
 * moves the cursor back. Synchronous; the caller truncates the log.
 */
export function startPromotedExport(
  sql: SqlStorage,
  kept: number,
  passFrom: number,
  active: boolean,
): void {
  const now = currentLsn(sql);
  if (!active) {
    setExportActive(sql, false);
    advanceExport(sql, now);
    return;
  }
  if (kept >= passFrom - 1) {
    sql.exec(
      "UPDATE export_state SET active = 1, exported_lsn = MAX(exported_lsn, ?)",
      now,
    );
  } else {
    sql.exec(
      "UPDATE export_state SET active = 1, exported_lsn = MAX(exported_lsn, ?)",
      kept,
    );
    if (now >= passFrom) {
      sql.exec(
        "INSERT INTO export_imports (from_lsn, to_lsn) VALUES (?, ?)",
        passFrom,
        now,
      );
    }
  }
  pruneImports(sql);
}

/**
 * Why the export may not run under these settings, or null when it may.
 * With a jurisdiction set, it runs only if `acknowledged` repeats it: an
 * acknowledgement given for one jurisdiction does not carry over to
 * another. An invalid jurisdiction refuses it too (fails closed).
 *
 * @param jurisdiction the `JURISDICTION` var.
 * @param acknowledged the `EXPORT_LEAVES_JURISDICTION` var.
 */
export function exportRefusal(
  jurisdiction: unknown,
  acknowledged: unknown,
): "jurisdiction" | "misconfigured" | null {
  let parsed: string | null;
  try {
    parsed = parseJurisdiction(jurisdiction);
  } catch {
    return "misconfigured";
  }
  return parsed === null || acknowledged === parsed ? null : "jurisdiction";
}

/** Where the export stands. */
export interface ExportState {
  readonly active: boolean;
  readonly exportedLsn: number;
}

/** Reads the export bookkeeping. */
export function readExportState(sql: SqlStorage): ExportState {
  const row = sql
    .exec<{
      exported_lsn: number;
      active: number;
    }>("SELECT exported_lsn, active FROM export_state")
    .one();
  return { active: row.active === 1, exportedLsn: row.exported_lsn };
}

/**
 * Turns the export on or off. Turned on, it starts with the oldest record
 * R2 does not have yet (everything older left the log when it was
 * shipped). Turned off, it lets the log go as far as R2 has it.
 * Synchronous; the caller truncates the log after turning it off.
 */
export function setExportActive(sql: SqlStorage, active: boolean): void {
  if (active) {
    sql.exec(
      `UPDATE export_state
       SET active = 1,
           exported_lsn = MAX(exported_lsn,
                              (SELECT shipped_lsn FROM backup_state))
       WHERE active = 0`,
    );
    pruneImports(sql);
  } else {
    sql.exec("UPDATE export_state SET active = 0 WHERE active = 1");
    sql.exec("DELETE FROM export_imports");
    sql.exec("DELETE FROM export_markers");
  }
}

/** Forgets the import ranges the cursor has passed. */
function pruneImports(sql: SqlStorage): void {
  sql.exec(
    `DELETE FROM export_imports
     WHERE to_lsn <= (SELECT exported_lsn FROM export_state)`,
  );
}

/**
 * Moves the cursor forward to `lsn` (never back). For a promoted copy,
 * whose history starts at its promotion, and for a skipped range.
 */
export function advanceExport(sql: SqlStorage, lsn: number): void {
  sql.exec("UPDATE export_state SET exported_lsn = MAX(exported_lsn, ?)", lsn);
  pruneImports(sql);
}

/**
 * Records that the change records after `before`, up to the current LSN,
 * were logged by a slot-move import, so that the export passes over them
 * (see the module comment). Must run inside the import's own transaction,
 * at its end, with `before` the LSN from its start: then the range holds
 * the import's records and nothing else. Does nothing while the export is
 * off: turned on, it starts with what R2 does not have yet, and an import
 * logged just before that is exported again, as it was before this
 * existed.
 */
export function recordImport(sql: SqlStorage, before: number): void {
  const after = currentLsn(sql);
  if (after <= before || !readExportState(sql).active) {
    return;
  }
  const extended = sql
    .exec(
      "UPDATE export_imports SET to_lsn = ? WHERE to_lsn = ? RETURNING from_lsn",
      after,
      before,
    )
    .toArray();
  if (extended.length === 0) {
    sql.exec(
      "INSERT INTO export_imports (from_lsn, to_lsn) VALUES (?, ?)",
      before + 1,
      after,
    );
  }
}

/** How many LSNs in `(after, upTo]` belong to import ranges. */
function importedBetween(sql: SqlStorage, after: number, upTo: number): number {
  if (upTo <= after) {
    return 0;
  }
  return sql
    .exec<{ n: number }>(
      `SELECT COALESCE(SUM(MIN(to_lsn, ?) - MAX(from_lsn - 1, ?)), 0) AS n
       FROM export_imports WHERE to_lsn > ? AND from_lsn <= ?`,
      upTo,
      after,
      after,
      upTo,
    )
    .one().n;
}

/**
 * Change records above the cursor: still to be exported, or passed over
 * (internal tables, imports). Counted from the LSNs, which are dense (see
 * changelog.ts "Ordering"), not by reading the log: exact, but after a
 * rollback to code from before the export (which may drop records the
 * export had not taken) it counts those records too.
 */
export function exportPendingCount(sql: SqlStorage): number {
  return Math.max(0, currentLsn(sql) - readExportState(sql).exportedLsn);
}

/**
 * Whether the log holds any record above the cursor, or a marker waits to
 * be sent. Two rows read at most.
 */
export function hasExportPending(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        `SELECT 1 FROM changelog
         WHERE lsn > (SELECT exported_lsn FROM export_state) LIMIT 1`,
      )
      .toArray().length > 0 ||
    sql.exec("SELECT 1 FROM export_markers LIMIT 1").toArray().length > 0
  );
}

/** The markers recorded at or below `upTo`, in LSN order. */
function markersUpTo(
  sql: SqlStorage,
  shard: string,
  upTo: number,
): { ids: number[]; records: { lsn: number; record: ExportRecord }[] } {
  const rows = sql
    .exec<{ id: number; lsn: number; at: number; record: string }>(
      "SELECT id, lsn, at, record FROM export_markers WHERE lsn <= ? ORDER BY lsn, id",
      upTo,
    )
    .toArray();
  return {
    ids: rows.map((row) => row.id),
    records: rows.flatMap((row) => {
      const marker = parseMarker(row.record);
      // One this module did not write is dropped with the rest, unsent.
      return marker === null
        ? []
        : [
            {
              lsn: row.lsn,
              record: {
                v: EXPORT_SCHEMA_VERSION,
                shard,
                lsn: row.lsn,
                at: row.at,
                op: "put",
                ...marker,
              },
            },
          ];
    }),
  };
}

/** A stored marker (see {@link recordMarker}), or null if malformed. */
function parseMarker(text: string): PromotionMarker | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const field = (name: string): unknown =>
    Object.getOwnPropertyDescriptor(value, name)?.value;
  const tbl = field("tbl");
  const promotion = field("promotion");
  const source = field("source");
  const copy = field("copy");
  const restoredLsn = field("restored_lsn");
  const slot = field("slot");
  if (
    (tbl !== "superseded" && tbl !== "promoted") ||
    typeof promotion !== "string" ||
    typeof source !== "string" ||
    typeof copy !== "string" ||
    typeof restoredLsn !== "number" ||
    (slot !== null && typeof slot !== "number")
  ) {
    return null;
  }
  return { tbl, promotion, source, copy, restored_lsn: restoredLsn, slot };
}

/** Forgets the markers just sent. */
function forgetMarkers(sql: SqlStorage, ids: readonly number[]): void {
  for (const id of ids) {
    sql.exec("DELETE FROM export_markers WHERE id = ?", id);
  }
}

/**
 * Change records kept only for the export: R2 has them, the stream does
 * not. What a stream that refuses records costs the shard. Counted from
 * the cursors, as {@link exportPendingCount} is, less the import ranges
 * in between: the export passes over those without the stream, so they
 * are no sign of a stream that refuses records, and must never make
 * {@link capExportBacklog} skip the commits around them.
 */
export function exportBacklog(sql: SqlStorage): number {
  const exported = readExportState(sql).exportedLsn;
  const shipped = sql
    .exec<{ shipped_lsn: number }>("SELECT shipped_lsn FROM backup_state")
    .one().shipped_lsn;
  return Math.max(
    0,
    shipped - exported - importedBetween(sql, exported, shipped),
  );
}

/** A skipped range of the log, for the error log line. */
export interface ExportGap {
  /** The first LSN not exported. */
  readonly fromLsn: number;
  /** The last LSN not exported. */
  readonly toLsn: number;
}

/**
 * The bytes of the row images of the log records in `(afterLsn, upToLsn]`
 * outside import ranges (the part of {@link exportBacklog} a byte bound
 * counts), read in LSN order and stopping once past `limit`: the result
 * is exact up to `limit`, and only says "more" beyond it. Reads the
 * records' lengths, so the caller adds up new ranges to a running total
 * rather than reading the whole backlog again (Shard.exportBacklogBytes).
 */
export function logBytesBetween(
  sql: SqlStorage,
  afterLsn: number,
  upToLsn: number,
  limit: number,
): number {
  let bytes = 0;
  if (upToLsn <= afterLsn) {
    return 0;
  }
  // Stopping early is safe: no await happens while the cursor is open.
  for (const row of sql.exec<{ n: number }>(
    `SELECT length(row) AS n FROM changelog AS c
     WHERE c.lsn > ? AND c.lsn <= ?
       AND NOT EXISTS (SELECT 1 FROM export_imports AS i
                       WHERE c.lsn BETWEEN i.from_lsn AND i.to_lsn)
     ORDER BY c.lsn`,
    afterLsn,
    upToLsn,
  )) {
    bytes += row.n;
    if (bytes > limit) {
      break;
    }
  }
  return bytes;
}

/**
 * Gives up a backlog past `limit` records (EXPORT_BACKLOG_MAX_RECORDS
 * but in tests), or past `byteLimit` bytes when `bytes` (the backlog's,
 * {@link logBytesBetween}) is: moves the cursor to `shipped_lsn`.
 * Synchronous; the caller truncates the log. Only for a stream that
 * refuses records: the caller decides that (Shard.exportChanges).
 * @returns the range skipped, or null when the backlog is within bounds.
 */
export function capExportBacklog(
  sql: SqlStorage,
  limit: number = EXPORT_BACKLOG_MAX_RECORDS,
  bytes = 0,
  byteLimit: number = EXPORT_BACKLOG_MAX_BYTES,
): ExportGap | null {
  const state = readExportState(sql);
  if (!state.active || (exportBacklog(sql) <= limit && bytes <= byteLimit)) {
    return null;
  }
  const shipped = sql
    .exec<{ shipped_lsn: number }>("SELECT shipped_lsn FROM backup_state")
    .one().shipped_lsn;
  advanceExport(sql, shipped);
  return { fromLsn: state.exportedLsn + 1, toLsn: shipped };
}

function stringAt(row: readonly ColumnValue[], index: number): string {
  const value = row[index];
  return typeof value === "string" ? value : String(value ?? "");
}

function numberAt(row: readonly ColumnValue[], index: number): number {
  const value = row[index];
  return typeof value === "number" ? value : Number(value ?? 0);
}

function nullableNumberAt(
  row: readonly ColumnValue[],
  index: number,
): number | null {
  const value = row[index];
  return value === null || value === undefined ? null : Number(value);
}

/** A string column that may be null or missing (an older row image). */
function nullableStringAt(
  row: readonly (string | number | null)[],
  index: number,
): string | null {
  const value = row[index];
  return typeof value === "string" ? value : null;
}

/**
 * Turns one change record into an export record, or null for one that is
 * not exported (an internal table, or a physical removal). Positions are
 * those of LOGGED_TABLES (changelog.ts); a row image from before a column
 * was added lacks it and gets the column's default (null).
 */
export function toExportRecord(
  shard: string,
  record: ChangeRecord,
): ExportRecord | null {
  if (record.op !== "put") {
    return null;
  }
  const base = {
    v: EXPORT_SCHEMA_VERSION,
    shard,
    lsn: record.lsn,
    at: record.at,
  };
  const row = record.row;
  switch (record.table) {
    case "kv_versions": {
      // key, seq, slot, value, written_at, superseded_seq, superseded_at,
      // expires_at, blob, written_by. A commit inserts a version with superseded_seq
      // null (kv.ts), and the only update of a version sets it, when a
      // later version supersedes it: a "put" with it set is that update,
      // the version itself unchanged and exported already. (A slot
      // move's import inserts versions with it set, but imports are
      // passed over before this; a restore runs on an inert copy.)
      if (row[5] !== null && row[5] !== undefined) {
        return null;
      }
      const blob = row[8] !== null && row[8] !== undefined;
      const value = row[3];
      return {
        ...base,
        tbl: "kv_versions",
        op: value === null || value === undefined ? "del" : "put",
        key: stringAt(row, 0),
        seq: numberAt(row, 1),
        slot: numberAt(row, 2),
        // A large value's row holds "" in place of the value.
        value: blob || typeof value !== "string" ? null : value,
        written_at: numberAt(row, 4),
        expires_at: nullableNumberAt(row, 7),
        blob,
        written_by: nullableStringAt(row, 9),
      };
    }
    case "accounts":
      // account_id, slot, kind, balance, version, created_by
      return {
        ...base,
        tbl: "accounts",
        op: "put",
        account_id: stringAt(row, 0),
        slot: numberAt(row, 1),
        kind: stringAt(row, 2),
        balance: numberAt(row, 3),
        version: numberAt(row, 4),
        created_by: nullableStringAt(row, 5),
      };
    case "entries":
      // account_id, version, slot, transfer_id, counterparty, amount,
      // balance_after, written_by
      return {
        ...base,
        tbl: "entries",
        op: "put",
        account_id: stringAt(row, 0),
        version: numberAt(row, 1),
        slot: numberAt(row, 2),
        transfer_id: stringAt(row, 3),
        counterparty: stringAt(row, 4),
        amount: numberAt(row, 5),
        balance_after: numberAt(row, 6),
        written_by: nullableStringAt(row, 7),
      };
    default:
      return null;
  }
}

/** What one batch did. */
export interface ExportBatchReport {
  /** Change records the cursor moved past (exported or skipped as internal). */
  readonly changes: number;
  /** Export records sent. */
  readonly sent: number;
  /**
   * A range missing from the log ahead of the cursor (removed by code that
   * did not know about the export), or null.
   */
  readonly gap: ExportGap | null;
}

/**
 * Reads the next batch above the cursor, sends its export records, and
 * advances the cursor past it once the send has succeeded, dropping from
 * the log what R2 has too.
 *
 * `commit` runs a synchronous step in one transaction (the shard's
 * `transactionSync`). The cursor is read again in it: a concurrent call
 * that advanced it further is not undone.
 *
 * @throws whatever the send throws; the cursor is then where it was.
 */
export async function exportBatch(
  sql: SqlStorage,
  sink: ExportSink,
  shard: string,
  commit: (step: () => void) => void,
): Promise<ExportBatchReport> {
  const { exportedLsn } = readExportState(sql);
  // Imports right above the cursor are passed over without reading them.
  let from = exportedLsn;
  for (;;) {
    const range = sql
      .exec<{ to_lsn: number }>(
        `SELECT to_lsn FROM export_imports
         WHERE from_lsn <= ? AND to_lsn > ? ORDER BY from_lsn DESC LIMIT 1`,
        from + 1,
        from,
      )
      .toArray()[0];
    if (range === undefined) {
      break;
    }
    from = range.to_lsn;
  }
  const passed = from - exportedLsn;
  const batch = readLogAfter(
    sql,
    from,
    EXPORT_BATCH_RECORDS,
    EXPORT_BATCH_BYTES,
  );
  const first = batch[0];
  const last = batch.at(-1);
  if (first === undefined || last === undefined) {
    // Nothing left above the cursor, though records were written there
    // (a release from before the export truncated them): a gap, reported
    // now as the push reports it, not at the next write.
    const top = currentLsn(sql);
    const gap = top > from ? { fromLsn: from + 1, toLsn: top } : null;
    const to = Math.max(from, top);
    // Markers at or below the cursor: their records are all sent.
    const markers = markersUpTo(sql, shard, to);
    if (markers.ids.length > 0) {
      await sink.send(markers.records.map((marker) => marker.record));
    }
    if (passed > 0 || markers.ids.length > 0 || gap !== null) {
      commit(() => {
        advanceExport(sql, to);
        forgetMarkers(sql, markers.ids);
        truncateLog(sql);
      });
    }
    return { changes: passed, sent: markers.ids.length, gap };
  }
  const gap =
    first.lsn > from + 1 ? { fromLsn: from + 1, toLsn: first.lsn - 1 } : null;
  // Imports further into the batch (behind the commits before them).
  const imports = sql
    .exec<{ from_lsn: number; to_lsn: number }>(
      `SELECT from_lsn, to_lsn FROM export_imports
       WHERE to_lsn > ? AND from_lsn <= ?`,
      from,
      last.lsn,
    )
    .toArray();
  const changes = batch
    .filter(
      (record) =>
        !imports.some(
          (range) => range.from_lsn <= record.lsn && record.lsn <= range.to_lsn,
        ),
    )
    .map((record) => toExportRecord(shard, record))
    .filter((record): record is ExportRecord => record !== null);
  // A marker goes after the records up to its LSN, before the later ones.
  const markers = markersUpTo(sql, shard, last.lsn);
  const records: ExportRecord[] = [];
  const waiting = [...markers.records];
  for (const record of changes) {
    for (
      let marker = waiting[0];
      marker !== undefined && marker.lsn < record.lsn;
      marker = waiting[0]
    ) {
      records.push(marker.record);
      waiting.shift();
    }
    records.push(record);
  }
  records.push(...waiting.map((marker) => marker.record));
  if (records.length > 0) {
    await sink.send(records);
  }
  commit(() => {
    advanceExport(sql, last.lsn);
    forgetMarkers(sql, markers.ids);
    truncateLog(sql);
  });
  return { changes: passed + batch.length, sent: records.length, gap };
}
