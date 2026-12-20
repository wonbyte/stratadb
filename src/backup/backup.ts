/**
 * Durability beyond one Durable Object: the shard's change log and
 * periodic snapshots are copied to R2, and a shard can be rebuilt from R2
 * alone, as of any retained point in its history.
 *
 * Objects, all under `shards/<shard name>/`:
 *
 *   log/<first LSN>-<last LSN>.ndjson      an immutable run of change records
 *   snapshots/<start LSN>-<run id>/part-<n>.ndjson  rows of the tables
 *   snapshots/<start LSN>-<run id>/manifest.json    written LAST; marks it
 *                                                   complete
 *
 * LSNs in keys are zero-padded so that listing returns them in order.
 *
 * Log shipping
 *  Records are read from the shard's `changelog` table, written to R2, and
 *  only then deleted locally. A crash between the two repeats the upload,
 *  possibly as a longer segment starting at the same LSN; replay skips
 *  records it has already applied, so overlapping segments are harmless.
 *
 * Snapshots are fuzzy
 *  A Durable Object cannot hold a read transaction open across the awaits
 *  of an upload, so a snapshot is read page by page while writes continue,
 *  and different pages reflect different moments. It is made exact by the
 *  log: the manifest records the LSN before the first page (start) and
 *  after the last (end), and a restore replays every record after `start`.
 *  Records are full-row images, so replaying one onto a page that already
 *  includes it changes nothing, and the result is exact at any LSN from
 *  `end` onwards. The manifest is only written once the log up to `end` is
 *  in R2, so a complete snapshot is always usable.
 *
 * Restore
 *  Pick the newest complete snapshot that ended at or before the target,
 *  load it, then replay log segments in LSN order up to the target,
 *  checking that no LSN is missing. Replay stops only at the end of a
 *  source transaction (see changelog.ts), so the result is a state the
 *  source was actually in: never half a transfer or half a commit. The
 *  report says which LSN that was; it can be before the LSN asked for.
 *
 *  The cost depends on how far back the target is, not on the total
 *  history: snapshots are found by their directory names (newest first),
 *  and the log is listed from the chosen snapshot onwards.
 *
 * Retention
 *  History is kept for at least BACKUP_RETENTION_MS. {@link pruneBackups}
 *  finds the newest complete snapshot that is already older than that (the
 *  base: every restore point inside the window is at or after it) and
 *  deletes what only restores before the base would need: older snapshots,
 *  unfinished snapshot runs older than the base, and log segments that end
 *  at or before the base's start LSN. Nothing is deleted while no snapshot
 *  is that old. A restore to a point before the base fails with
 *  `backup_incomplete`, naming the missing log.
 *
 *  Pruning follows snapshots, so the history in R2 can reach back further
 *  than the window (up to the base's start). A restore is still refused
 *  (`backup_incomplete`) when the state it would rebuild was replaced
 *  more than BACKUP_RETENTION_MS ago: the R2 object of a large value is
 *  deleted BLOB_GRACE_MS (src/kv/kv.ts, a little longer than the window)
 *  after the last version that referred to it was replaced, so such a
 *  state could refer to objects already gone. A state that was never
 *  replaced (the newest one) is current, and its objects are live.
 */

import {
  applyChange,
  applyRow,
  currentLsn,
  dumpTablePage,
  LOGGED_TABLES,
  markShipped,
  readBackupState,
  readUnshipped,
  recordSnapshot,
  type ChangeRecord,
  type ColumnValue,
  type TableRow,
} from "./changelog";
import { DomainError } from "../core/errors";

/** Most change records in one log segment. */
export const LOG_SEGMENT_ROWS = 1_000;
/** Approximate byte budget of one log segment or snapshot part. */
export const BACKUP_OBJECT_BYTES = 4 * 1024 * 1024;
/** Most rows in one snapshot part. */
export const SNAPSHOT_PART_ROWS = 2_000;

/**
 * How long every point of a shard's history stays restorable, in
 * milliseconds. Older history is deleted by {@link pruneBackups}.
 */
export const BACKUP_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
/** Most objects one pruning run deletes; the next run continues. */
const PRUNE_MAX_DELETES = 5_000;
/** Most keys in one R2 delete call. */
const R2_DELETE_BATCH = 1_000;

/** Most snapshot manifests listSnapshots reads at once. */
const MANIFEST_READ_CONCURRENCY = 8;

/** Width of a zero-padded LSN in an object key. */
const LSN_KEY_DIGITS = 16;
const MANIFEST_NAME = "manifest.json";

/** Describes a complete snapshot. */
export interface SnapshotManifest {
  /**
   * The snapshot's directory under `snapshots/`: the zero-padded start LSN
   * followed by a random run id. The run id keeps two snapshots that start
   * at the same LSN (a retried request overlapping the first attempt, or the
   * alarm and an operator) from writing into each other's parts. Manifests
   * written before this field existed use the padded start LSN alone.
   */
  readonly id?: string;
  /** The newest LSN before the first row was read. Replay starts after it. */
  readonly startLsn: number;
  /** The newest LSN after the last row was read. Exact from here on. */
  readonly endLsn: number;
  /** When the snapshot completed, in milliseconds. For choosing by time. */
  readonly endAt: number;
  readonly parts: number;
  readonly rows: number;
}

/** What a shipping run did. */
export interface ShipReport {
  /** Records uploaded by this run. */
  readonly records: number;
  /** Every record up to this LSN is now in R2. */
  readonly shippedLsn: number;
}

/** The point to restore to. With neither field: the newest state in R2. */
export interface RestoreTarget {
  /** Stop after this LSN of the source shard. */
  readonly lsn?: number;
  /** Stop before the first change committed after this time (ms). */
  readonly time?: number;
}

/** What a restore did. */
export interface RestoreReport {
  /** Start LSN of the snapshot used, or null when rebuilt from the log alone. */
  readonly snapshotStartLsn: number | null;
  /** Rows loaded from the snapshot. */
  readonly snapshotRows: number;
  /** Change records replayed on top. */
  readonly replayedRecords: number;
  /** The source LSN the target now corresponds to. */
  readonly restoredLsn: number;
  /**
   * When the source replaced that state: the time of its first change
   * after `restoredLsn`, in milliseconds; null when R2 holds none (the
   * state was the newest one R2 had).
   */
  readonly replacedAt: number | null;
}

function pad(lsn: number): string {
  return String(lsn).padStart(LSN_KEY_DIGITS, "0");
}

function shardPrefix(shardName: string): string {
  return `shards/${shardName}/`;
}

function logPrefix(shardName: string): string {
  return `${shardPrefix(shardName)}log/`;
}

function snapshotPrefix(shardName: string): string {
  return `${shardPrefix(shardName)}snapshots/`;
}

function ndjson(lines: readonly unknown[]): string {
  return lines.map((line) => `${JSON.stringify(line)}\n`).join("");
}

function parseNdjson<T>(text: string): T[] {
  try {
    return text
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as T);
  } catch {
    throw new DomainError(
      "backup_incomplete",
      "a backup object contains malformed JSON",
    );
  }
}

async function readObject(bucket: R2Bucket, key: string): Promise<string> {
  const object = await bucket.get(key);
  if (object === null) {
    throw new DomainError(
      "backup_incomplete",
      `backup object ${key} is missing`,
    );
  }
  return object.text();
}

/**
 * Uploads unshipped change records, one segment per batch, until none are
 * left or `maxSegments` have been written.
 *
 * Each batch is read synchronously, uploaded, and only then removed from
 * the shard. Requests may run during the upload and append new records;
 * those are simply not part of this batch.
 */
export async function shipLog(
  bucket: R2Bucket,
  shardName: string,
  sql: SqlStorage,
  maxSegments: number,
): Promise<ShipReport> {
  let records = 0;
  for (let segment = 0; segment < maxSegments; segment++) {
    const batch = readUnshipped(sql, LOG_SEGMENT_ROWS, BACKUP_OBJECT_BYTES);
    const first = batch[0];
    const last = batch.at(-1);
    if (first === undefined || last === undefined) {
      break;
    }
    // semguard: -typescript/no-await-in-loop -- segments are shipped in LSN order: each is marked shipped before the next is read
    await bucket.put(
      `${logPrefix(shardName)}${pad(first.lsn)}-${pad(last.lsn)}.ndjson`,
      ndjson(batch),
    );
    markShipped(sql, last.lsn);
    records += batch.length;
  }
  return { records, shippedLsn: readBackupState(sql).shippedLsn };
}

/**
 * Where an unfinished snapshot stands, so that the next run carries on
 * from there: one row, present only while a snapshot is under way. Not a
 * logged table: it describes the backup, it is not data.
 */
export const SNAPSHOT_PROGRESS_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE snapshot_progress (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     snapshot_id TEXT NOT NULL,
     start_lsn INTEGER NOT NULL,
     table_index INTEGER NOT NULL,
     after TEXT,
     parts INTEGER NOT NULL,
     rows INTEGER NOT NULL
   )`,
];

interface SnapshotProgress {
  readonly id: string;
  readonly startLsn: number;
  /** Index into LOGGED_TABLES of the table being copied. */
  readonly table: number;
  /** The primary key of the last row copied from that table, or null. */
  readonly after: readonly ColumnValue[] | null;
  readonly parts: number;
  readonly rows: number;
}

function readProgress(sql: SqlStorage): SnapshotProgress | null {
  const row = sql
    .exec<{
      snapshot_id: string;
      start_lsn: number;
      table_index: number;
      after: string | null;
      parts: number;
      rows: number;
    }>(
      `SELECT snapshot_id, start_lsn, table_index, after, parts, rows
       FROM snapshot_progress`,
    )
    .toArray()[0];
  return row === undefined
    ? null
    : {
        id: row.snapshot_id,
        startLsn: row.start_lsn,
        table: row.table_index,
        // Written only below, from a primary key's values.
        after:
          row.after === null ? null : (JSON.parse(row.after) as ColumnValue[]),
        parts: row.parts,
        rows: row.rows,
      };
}

function writeProgress(sql: SqlStorage, progress: SnapshotProgress): void {
  sql.exec(
    `INSERT OR REPLACE INTO snapshot_progress
       (id, snapshot_id, start_lsn, table_index, after, parts, rows)
     VALUES (1, ?, ?, ?, ?, ?, ?)`,
    progress.id,
    progress.startLsn,
    progress.table,
    progress.after === null ? null : JSON.stringify(progress.after),
    progress.parts,
    progress.rows,
  );
}

/** True while a snapshot has been started and not finished. */
export function snapshotInProgress(sql: SqlStorage): boolean {
  return readProgress(sql) !== null;
}

/**
 * Writes a snapshot of the shard to R2, or the next part of one: at most
 * `maxParts` objects per call. See the module comment for why it is fuzzy
 * and how the log makes it exact.
 *
 * Progress is saved after every part, so a snapshot too large for one
 * call (one alarm run) carries on in the next, even after an eviction: a
 * part whose upload was cut off is written again, under the same name.
 * The fuzziness makes that safe: a restore replays the log from the
 * snapshot's start, however long the snapshot took.
 *
 * @returns the manifest once the snapshot is complete, null when parts
 *   remain for a later call.
 */
export async function writeSnapshot(
  bucket: R2Bucket,
  shardName: string,
  sql: SqlStorage,
  maxParts = Number.POSITIVE_INFINITY,
  ship: typeof shipLog = shipLog,
): Promise<SnapshotManifest | null> {
  let progress = readProgress(sql);
  if (progress === null) {
    const startLsn = currentLsn(sql);
    progress = {
      id: `${pad(startLsn)}-${crypto.randomUUID()}`,
      startLsn,
      table: 0,
      after: null,
      parts: 0,
      rows: 0,
    };
    writeProgress(sql, progress);
  }
  const prefix = `${snapshotPrefix(shardName)}${progress.id}/`;
  let written = 0;
  for (;;) {
    const current: SnapshotProgress = progress;
    const spec = LOGGED_TABLES[current.table];
    if (spec === undefined) {
      break;
    }
    if (written >= maxParts) {
      return null;
    }
    const page = dumpTablePage(
      sql,
      spec,
      progress.after,
      SNAPSHOT_PART_ROWS,
      BACKUP_OBJECT_BYTES,
    );
    let parts: number = progress.parts;
    let rows: number = progress.rows;
    if (page.rows.length > 0) {
      const lines: TableRow[] = page.rows.map((row) => ({
        table: spec.name,
        row,
      }));
      // semguard: -typescript/no-await-in-loop -- snapshot parts are written in order, each recorded in the stored progress before the next is dumped
      await bucket.put(`${prefix}part-${pad(parts)}.ndjson`, ndjson(lines));
      parts += 1;
      rows += page.rows.length;
      written += 1;
    }
    progress =
      page.next === null
        ? { ...progress, table: progress.table + 1, after: null, parts, rows }
        : { ...progress, after: page.next, parts, rows };
    writeProgress(sql, progress);
  }

  // The snapshot is only usable together with the log up to its end, so
  // that log must be in R2 before the manifest declares it complete.
  const endLsn = currentLsn(sql);
  let remaining = maxParts - written;
  while (readBackupState(sql).shippedLsn < endLsn) {
    if (remaining <= 0) {
      return null;
    }
    // semguard: -typescript/no-await-in-loop -- the log is shipped one segment at a time, in LSN order, until it reaches the snapshot's end
    const shipped = await ship(bucket, shardName, sql, 1);
    remaining -= 1;
    if (shipped.records === 0) {
      // Nothing left to ship yet still short of the end: the log does not
      // reach it (a restored copy keeps no log of its own). Waiting would
      // spin for ever.
      throw new Error(
        `the change log of ${shardName} ends at LSN ${shipped.shippedLsn}, before the snapshot's end at ${endLsn}`,
      );
    }
  }
  const endAt = Date.now();
  const manifest: SnapshotManifest = {
    id: progress.id,
    startLsn: progress.startLsn,
    endLsn,
    endAt,
    parts: progress.parts,
    rows: progress.rows,
  };
  await bucket.put(`${prefix}${MANIFEST_NAME}`, JSON.stringify(manifest));
  recordSnapshot(sql, endLsn, endAt);
  sql.exec("DELETE FROM snapshot_progress");
  return manifest;
}

/**
 * Lists the snapshot directories of a shard, newest start LSN first. One
 * entry per snapshot (not per part), and no object is read.
 */
async function listSnapshotDirs(
  bucket: R2Bucket,
  shardName: string,
): Promise<{ readonly id: string; readonly startLsn: number }[]> {
  const prefix = snapshotPrefix(shardName);
  const dirs: { id: string; startLsn: number }[] = [];
  let cursor: string | undefined;
  do {
    // semguard: -typescript/no-await-in-loop -- each page's cursor comes from the previous page
    const page: R2Objects = await bucket.list({
      prefix,
      delimiter: "/",
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const dir of page.delimitedPrefixes) {
      const id = dir.slice(prefix.length, -1);
      const startLsn = Number(/^(\d+)/.exec(id)?.[1]);
      if (Number.isSafeInteger(startLsn)) {
        dirs.push({ id, startLsn });
      }
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return dirs.sort((a, b) => b.startLsn - a.startLsn);
}

async function readManifest(
  bucket: R2Bucket,
  shardName: string,
  id: string,
): Promise<SnapshotManifest | null> {
  const object = await bucket.get(
    `${snapshotPrefix(shardName)}${id}/${MANIFEST_NAME}`,
  );
  if (object === null) {
    return null; // Not complete: no manifest yet, or the run died.
  }
  try {
    return { id, ...(JSON.parse(await object.text()) as SnapshotManifest) };
  } catch {
    throw new DomainError(
      "backup_incomplete",
      `snapshot manifest ${id} of ${shardName} contains malformed JSON`,
    );
  }
}

/** Reads the manifests of all complete snapshots of a shard. For operators. */
export async function listSnapshots(
  bucket: R2Bucket,
  shardName: string,
): Promise<SnapshotManifest[]> {
  const dirs = await listSnapshotDirs(bucket, shardName);
  const manifests: SnapshotManifest[] = [];
  // Independent reads, a few at a time; kept in the order listed.
  for (let i = 0; i < dirs.length; i += MANIFEST_READ_CONCURRENCY) {
    const batch = dirs.slice(i, i + MANIFEST_READ_CONCURRENCY);
    // semguard: -typescript/no-await-in-loop -- one bounded batch of manifest reads at a time, so a shard with many snapshots does not open them all at once
    const read = await Promise.all(
      batch.map((dir) => readManifest(bucket, shardName, dir.id)),
    );
    for (const manifest of read) {
      if (manifest !== null) {
        manifests.push(manifest);
      }
    }
  }
  return manifests.sort((a, b) => a.endLsn - b.endLsn);
}

/**
 * The newest complete snapshot that ended at or before the target. Reads
 * manifests newest first and stops at the first that fits, so restoring to
 * a recent point reads one or two manifests however many snapshots exist.
 */
async function chooseSnapshot(
  bucket: R2Bucket,
  shardName: string,
  target: RestoreTarget,
): Promise<SnapshotManifest | null> {
  const dirs = await listSnapshotDirs(bucket, shardName);
  for (const dir of dirs) {
    if (target.lsn !== undefined && dir.startLsn > target.lsn) {
      continue; // Ends even later than it starts: cannot fit.
    }
    // semguard: -typescript/no-await-in-loop -- manifests are read newest first, stopping at the first that fits the target
    const manifest = await readManifest(bucket, shardName, dir.id);
    if (
      manifest !== null &&
      (target.lsn === undefined || manifest.endLsn <= target.lsn) &&
      (target.time === undefined || manifest.endAt <= target.time)
    ) {
      return manifest;
    }
  }
  return null;
}

/** What a pruning run did. */
export interface PruneReport {
  /** Start LSN of the oldest snapshot kept, or null when nothing was old enough. */
  readonly baseStartLsn: number | null;
  readonly deletedSnapshots: number;
  readonly deletedLogSegments: number;
  /** True when the run stopped at its delete budget; the next one goes on. */
  readonly more: boolean;
}

/**
 * Deletes the backup history of a shard that is older than the retention
 * window and not needed for any restore inside it (see the module
 * comment). Safe to run at any time and concurrently with shipping and
 * snapshots: it only deletes objects that no restore in the window reads,
 * and new objects are always newer than the base.
 */
export async function pruneBackups(
  bucket: R2Bucket,
  shardName: string,
  now: number,
): Promise<PruneReport> {
  const cutoff = now - BACKUP_RETENTION_MS;
  const dirs = await listSnapshotDirs(bucket, shardName);
  let base: SnapshotManifest | null = null;
  for (const dir of dirs) {
    // semguard: -typescript/no-await-in-loop -- manifests are read newest first, stopping at the first old enough to be the base
    const manifest = await readManifest(bucket, shardName, dir.id);
    if (manifest !== null && manifest.endAt <= cutoff) {
      base = manifest;
      break;
    }
  }
  if (base === null) {
    return {
      baseStartLsn: null,
      deletedSnapshots: 0,
      deletedLogSegments: 0,
      more: false,
    };
  }
  const baseStart = base.startLsn;
  // Manifests are deleted first in an upfront batch so an interrupted run
  // never leaves a snapshot that looks complete while missing parts.
  const manifests: string[] = [];
  const partsAndLogs: string[] = [];
  const totalDoomed = (): number => manifests.length + partsAndLogs.length;
  let deletedSnapshots = 0;
  let deletedLogSegments = 0;

  for (const dir of dirs) {
    if (dir.startLsn >= baseStart || totalDoomed() >= PRUNE_MAX_DELETES) {
      continue;
    }
    const prefix = `${snapshotPrefix(shardName)}${dir.id}/`;
    const manifestKey = `${prefix}${MANIFEST_NAME}`;
    manifests.push(manifestKey);
    let cursor: string | undefined;
    do {
      // semguard: -typescript/no-await-in-loop -- each page's cursor comes from the previous page, and listing stops at PRUNE_MAX_DELETES
      const page: R2Objects = await bucket.list({
        prefix,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const object of page.objects) {
        if (object.key === manifestKey) {
          continue;
        }
        if (totalDoomed() >= PRUNE_MAX_DELETES) {
          break;
        }
        partsAndLogs.push(object.key);
      }
      cursor =
        page.truncated && totalDoomed() < PRUNE_MAX_DELETES
          ? page.cursor
          : undefined;
    } while (cursor !== undefined);
    deletedSnapshots += 1;
  }

  // Segments are listed in LSN order, so the first one that reaches past
  // the base's start ends the scan.
  const prefix = logPrefix(shardName);
  const pattern = /(\d+)-(\d+)\.ndjson$/;
  let cursor: string | undefined;
  let done = false;
  while (totalDoomed() < PRUNE_MAX_DELETES) {
    // semguard: -typescript/no-await-in-loop -- each page's cursor comes from the previous page, and the scan stops at the first segment past the base
    const page: R2Objects = await bucket.list({
      prefix,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const object of page.objects) {
      const last = Number(pattern.exec(object.key)?.[2]);
      if (!Number.isSafeInteger(last) || last > baseStart) {
        done = true;
        break;
      }
      if (totalDoomed() >= PRUNE_MAX_DELETES) {
        break;
      }
      partsAndLogs.push(object.key);
      deletedLogSegments += 1;
    }
    cursor = page.truncated && !done ? page.cursor : undefined;
    if (cursor === undefined) {
      break;
    }
  }

  for (let index = 0; index < manifests.length; index += R2_DELETE_BATCH) {
    // semguard: -typescript/no-await-in-loop -- every manifest is deleted before any part, so no snapshot is listed complete while its parts go
    await bucket.delete(manifests.slice(index, index + R2_DELETE_BATCH));
  }
  for (let index = 0; index < partsAndLogs.length; index += R2_DELETE_BATCH) {
    // semguard: -typescript/no-await-in-loop -- parts and segments are deleted only after every manifest, one R2 batch at a time
    await bucket.delete(partsAndLogs.slice(index, index + R2_DELETE_BATCH));
  }
  return {
    baseStartLsn: baseStart,
    deletedSnapshots,
    deletedLogSegments,
    more: totalDoomed() >= PRUNE_MAX_DELETES,
  };
}

interface LogSegment {
  readonly key: string;
  readonly first: number;
  readonly last: number;
}

/**
 * Yields a shard's log segments in LSN order, starting with any that could
 * hold the record after `afterLsn`. Lists page by page, so a restore that
 * reaches its target early does not list the rest of the log.
 *
 * A segment never holds more than LOG_SEGMENT_ROWS records, so one that
 * contains `afterLsn + 1` cannot start more than that many LSNs earlier.
 */
async function* segmentsFrom(
  bucket: R2Bucket,
  shardName: string,
  afterLsn: number,
): AsyncGenerator<LogSegment> {
  const prefix = logPrefix(shardName);
  const pattern = /(\d+)-(\d+)\.ndjson$/;
  const from = afterLsn - LOG_SEGMENT_ROWS;
  let cursor: string | undefined;
  do {
    // semguard: -typescript/no-await-in-loop -- each page's cursor comes from the previous page
    const page: R2Objects = await bucket.list({
      prefix,
      ...(from > 0 ? { startAfter: `${prefix}${pad(from)}` } : {}),
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const object of page.objects) {
      const match = pattern.exec(object.key);
      if (match !== null) {
        // Keys are zero-padded, so listing order is (first, last) order.
        yield {
          key: object.key,
          first: Number(match[1]),
          last: Number(match[2]),
        };
      }
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
}

/** Whether replay must stop before this record. */
function isBeyond(record: ChangeRecord, target: RestoreTarget): boolean {
  return (
    (target.lsn !== undefined && record.lsn > target.lsn) ||
    (target.time !== undefined && record.at > target.time)
  );
}

/** A row a source wrote after some LSN, found by `findLogMarks`. */
export interface LogMark {
  readonly table: "entries" | "holds" | "kv_parts";
  /** The transfer id (ledger rows) or transaction id (parts and commits). */
  readonly id: string;
  /** The account (ledger rows) or slot (parts and commits) it is for. */
  readonly of: string;
  /** For ledger rows: the account on the transfer's other side. */
  readonly counterparty?: string;
  /**
   * For parts: the transaction's fingerprint, which tells its commit
   * records from a single-key write's under the same idempotency key.
   */
  readonly fingerprint?: string;
  /** The LSN that ends the source transaction that wrote it. */
  readonly endLsn: number;
}

type Mark = Omit<LogMark, "endLsn">;

/** Most log records `findLogMarks` reads. */
const MAX_MARK_RECORDS = 100_000;

/** Result of scanning log marks, including whether the read limit was hit. */
export interface LogMarksResult {
  readonly marks: readonly LogMark[];
  readonly truncated: boolean;
}

/**
 * Lists the ledger rows and multi-slot transaction parts the log of
 * `sourceShard` wrote after `afterLsn`, up to the first record stamped
 * after `untilAt` (or the end of the log, a gap, or a read limit). Each
 * key appears once, with the earliest transaction that wrote it.
 */
export async function findLogMarks(
  bucket: R2Bucket,
  sourceShard: string,
  afterLsn: number,
  untilAt: number,
): Promise<LogMarksResult> {
  const marks = new Map<string, LogMark>();
  let pending: Mark[] = [];
  let seen = afterLsn;
  let read = 0;
  for await (const segment of segmentsFrom(bucket, sourceShard, afterLsn)) {
    if (segment.last <= seen) {
      continue;
    }
    const records = parseNdjson<ChangeRecord>(
      // semguard: -typescript/no-await-in-loop -- segments are read in LSN order, stopping at a gap, past untilAt or at MAX_MARK_RECORDS
      await readObject(bucket, segment.key),
    );
    for (const record of records) {
      if (record.lsn <= seen) {
        continue;
      }
      if (record.lsn !== seen + 1 || record.at > untilAt) {
        return { marks: [...marks.values()], truncated: false };
      }
      seen = record.lsn;
      read += 1;
      if (record.op === "put") {
        const mark = markOf(record);
        if (mark !== null) {
          pending.push(mark);
        }
      }
      if (record.txnEnd !== false) {
        for (const mark of pending) {
          const id = JSON.stringify([mark.table, mark.id, mark.of]);
          if (!marks.has(id)) {
            marks.set(id, { ...mark, endLsn: record.lsn });
          }
        }
        pending = [];
        if (read >= MAX_MARK_RECORDS) {
          return { marks: [...marks.values()], truncated: true };
        }
      }
    }
  }
  return { marks: [...marks.values()], truncated: false };
}

/** The mark of one logged row, by its column positions (see LOGGED_TABLES). */
function markOf(record: ChangeRecord): Mark | null {
  const [a, b, , d, e] = record.row;
  switch (record.table) {
    case "entries": // account_id, version, slot, transfer_id, counterparty, ...
      return {
        table: "entries",
        id: String(d),
        of: String(a),
        counterparty: String(e),
      };
    case "holds": // account_id, transfer_id, slot, counterparty, ...
      return {
        table: "holds",
        id: String(b),
        of: String(a),
        counterparty: String(d),
      };
    case "kv_parts": // txn_id, slot, attempt, fingerprint, ...
      return {
        table: "kv_parts",
        id: String(a),
        of: String(b),
        fingerprint: String(d),
      };
    default:
      return null;
  }
}

/**
 * Rebuilds a shard's data, from R2 alone, into the (empty) database `sql`.
 *
 * @param transaction runs a function in one synchronous SQLite transaction;
 *   each snapshot part and each log segment is applied in one.
 * @throws DomainError `backup_incomplete` when the log has a gap, does not
 *   reach the end of the snapshot it has to complete or the LSN asked for,
 *   or an object is missing or unreadable.
 */
export async function restoreFromBackup(
  bucket: R2Bucket,
  sourceShard: string,
  sql: SqlStorage,
  transaction: (apply: () => void) => void,
  target: RestoreTarget,
  resumeAfter?: number,
  now: number = Date.now(),
): Promise<RestoreReport> {
  // Resuming: `sql` already holds the source as of `resumeAfter` (the end
  // of a transaction), so replay picks up right after it.
  const snapshot =
    resumeAfter === undefined
      ? await chooseSnapshot(bucket, sourceShard, target)
      : null;
  let snapshotRows = 0;
  if (snapshot !== null) {
    const prefix = `${snapshotPrefix(sourceShard)}${snapshot.id ?? pad(snapshot.startLsn)}/`;
    for (let part = 0; part < snapshot.parts; part++) {
      const rows = parseNdjson<TableRow>(
        // semguard: -typescript/no-await-in-loop -- snapshot parts are read and applied one at a time, so one part at a time is in memory
        await readObject(bucket, `${prefix}part-${pad(part)}.ndjson`),
      );
      transaction(() => rows.forEach((row) => applyRow(sql, row)));
      snapshotRows += rows.length;
    }
    if (snapshotRows !== snapshot.rows) {
      throw new DomainError(
        "backup_incomplete",
        `snapshot ${snapshot.id ?? pad(snapshot.startLsn)} of ${sourceShard} has ${snapshotRows} rows, expected ${snapshot.rows}`,
      );
    }
  }

  // `seen`: the last LSN read, in order. `applied`: the end of the last
  // whole transaction applied. Records in between belong to a transaction
  // whose end has not been read yet; they wait in `pending`.
  let seen = snapshot?.startLsn ?? resumeAfter ?? 0;
  let applied = seen;
  let pending: ChangeRecord[] = [];
  let replayedRecords = 0;
  let reachedTarget = false;
  // When the state rebuilt was replaced: the time of the first record
  // after `applied`, null while none has been read.
  let replacedAt: number | null = null;
  for await (const segment of segmentsFrom(bucket, sourceShard, seen)) {
    if (reachedTarget) {
      break;
    }
    if (segment.last <= seen) {
      continue;
    }
    const records = parseNdjson<ChangeRecord>(
      // semguard: -typescript/no-await-in-loop -- segments are replayed in LSN order, stopping at the target
      await readObject(bucket, segment.key),
    );
    transaction(() => {
      for (const record of records) {
        if (record.lsn <= seen) {
          continue;
        }
        // A gap is checked before the target: otherwise a restore to a
        // point whose log is gone (deleted by retention, or lost) would
        // stop "at the target" with nothing applied, and report success.
        // Only an LSN target already reached can make a gap irrelevant.
        if (
          record.lsn !== seen + 1 &&
          !(target.lsn !== undefined && target.lsn <= seen)
        ) {
          throw new DomainError(
            "backup_incomplete",
            `the change log of ${sourceShard} is missing LSN ${seen + 1}; history older than the retention window is deleted`,
          );
        }
        if (isBeyond(record, target)) {
          // The transaction in `pending` does not end in time: drop it.
          replacedAt = (pending[0] ?? record).at;
          reachedTarget = true;
          return;
        }
        seen = record.lsn;
        pending.push(record);
        if (record.txnEnd !== false) {
          for (const change of pending) {
            applyChange(sql, change);
          }
          replayedRecords += pending.length;
          applied = record.lsn;
          pending = [];
        }
      }
    });
  }

  if (snapshot !== null && applied < snapshot.endLsn) {
    throw new DomainError(
      "backup_incomplete",
      `the change log of ${sourceShard} ends at LSN ${applied}, before the snapshot's end ${snapshot.endLsn}`,
    );
  }
  if (!reachedTarget && target.lsn !== undefined && seen < target.lsn) {
    throw new DomainError(
      "backup_incomplete",
      `the change log of ${sourceShard} in R2 ends at LSN ${seen}, before the requested LSN ${target.lsn}`,
    );
  }
  const unfinished = pending[0];
  if (replacedAt === null && unfinished !== undefined) {
    replacedAt = unfinished.at;
  }
  if (replacedAt !== null && replacedAt <= now - BACKUP_RETENTION_MS) {
    throw new DomainError(
      "backup_incomplete",
      `the state of ${sourceShard} at LSN ${applied} was replaced more than ${BACKUP_RETENTION_MS / 86_400_000} days ago; history older than the retention window is not restorable`,
    );
  }
  return {
    snapshotStartLsn: snapshot?.startLsn ?? null,
    snapshotRows,
    replayedRecords,
    restoredLsn: applied,
    replacedAt,
  };
}
