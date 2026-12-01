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
 *  checking that no LSN is missing.
 *
 * What is NOT here: pruning of old segments and snapshots. Nothing in R2
 * is ever deleted by this code.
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
import { DomainError } from "./errors";

/** Most change records in one log segment. */
export const LOG_SEGMENT_ROWS = 1_000;
/** Approximate byte budget of one log segment or snapshot part. */
export const BACKUP_OBJECT_BYTES = 4 * 1024 * 1024;
/** Most rows in one snapshot part. */
export const SNAPSHOT_PART_ROWS = 2_000;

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
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as T);
}

/** Lists every key under a prefix, following pagination to the end. */
async function listKeys(bucket: R2Bucket, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page: R2Objects = await bucket.list({
      prefix,
      ...(cursor === undefined ? {} : { cursor }),
    });
    keys.push(...page.objects.map((object) => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return keys;
}

async function readObject(bucket: R2Bucket, key: string): Promise<string> {
  const object = await bucket.get(key);
  if (object === null) {
    throw new Error(`backup object ${key} disappeared`);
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
 * Writes a complete snapshot of the shard to R2. See the module comment
 * for why it is fuzzy and how the log makes it exact.
 */
export async function writeSnapshot(
  bucket: R2Bucket,
  shardName: string,
  sql: SqlStorage,
): Promise<SnapshotManifest> {
  const startLsn = currentLsn(sql);
  const id = `${pad(startLsn)}-${crypto.randomUUID()}`;
  const prefix = `${snapshotPrefix(shardName)}${id}/`;
  let parts = 0;
  let rows = 0;
  for (const spec of LOGGED_TABLES) {
    let after: readonly ColumnValue[] | null = null;
    do {
      const page = dumpTablePage(
        sql,
        spec,
        after,
        SNAPSHOT_PART_ROWS,
        BACKUP_OBJECT_BYTES,
      );
      if (page.rows.length > 0) {
        const lines: TableRow[] = page.rows.map((row) => ({
          table: spec.name,
          row,
        }));
        await bucket.put(`${prefix}part-${pad(parts)}.ndjson`, ndjson(lines));
        parts += 1;
        rows += page.rows.length;
      }
      after = page.next;
    } while (after !== null);
  }

  // The snapshot is only usable together with the log up to its end, so
  // that log must be in R2 before the manifest declares it complete.
  const endLsn = currentLsn(sql);
  while (readBackupState(sql).shippedLsn < endLsn) {
    await shipLog(bucket, shardName, sql, 1);
  }
  const endAt = Date.now();
  const manifest: SnapshotManifest = {
    id,
    startLsn,
    endLsn,
    endAt,
    parts,
    rows,
  };
  await bucket.put(`${prefix}${MANIFEST_NAME}`, JSON.stringify(manifest));
  recordSnapshot(sql, endLsn, endAt);
  return manifest;
}

/** Reads the manifests of all complete snapshots of a shard. */
export async function listSnapshots(
  bucket: R2Bucket,
  shardName: string,
): Promise<SnapshotManifest[]> {
  const keys = await listKeys(bucket, snapshotPrefix(shardName));
  const manifests: SnapshotManifest[] = [];
  for (const key of keys.filter((key) => key.endsWith(`/${MANIFEST_NAME}`))) {
    manifests.push(
      JSON.parse(await readObject(bucket, key)) as SnapshotManifest,
    );
  }
  return manifests.sort((a, b) => a.endLsn - b.endLsn);
}

/** The newest complete snapshot that ended at or before the target. */
function chooseSnapshot(
  manifests: readonly SnapshotManifest[],
  target: RestoreTarget,
): SnapshotManifest | null {
  const usable = manifests.filter(
    (manifest) =>
      (target.lsn === undefined || manifest.endLsn <= target.lsn) &&
      (target.time === undefined || manifest.endAt <= target.time),
  );
  return usable.at(-1) ?? null;
}

interface LogSegment {
  readonly key: string;
  readonly first: number;
  readonly last: number;
}

/** Lists a shard's log segments in LSN order. */
async function listSegments(
  bucket: R2Bucket,
  shardName: string,
): Promise<LogSegment[]> {
  const pattern = /(\d+)-(\d+)\.ndjson$/;
  const segments: LogSegment[] = [];
  for (const key of await listKeys(bucket, logPrefix(shardName))) {
    const match = pattern.exec(key);
    if (match !== null) {
      segments.push({ key, first: Number(match[1]), last: Number(match[2]) });
    }
  }
  return segments.sort((a, b) => a.first - b.first || a.last - b.last);
}

/** Whether replay must stop before this record. */
function isBeyond(record: ChangeRecord, target: RestoreTarget): boolean {
  return (
    (target.lsn !== undefined && record.lsn > target.lsn) ||
    (target.time !== undefined && record.at > target.time)
  );
}

/**
 * Rebuilds a shard's data, from R2 alone, into the (empty) database `sql`.
 *
 * @param transaction runs a function in one synchronous SQLite transaction;
 *   each snapshot part and each log segment is applied in one.
 * @throws DomainError `backup_incomplete` when the log has a gap or does
 *   not reach the end of the snapshot it has to complete.
 */
export async function restoreFromBackup(
  bucket: R2Bucket,
  sourceShard: string,
  sql: SqlStorage,
  transaction: (apply: () => void) => void,
  target: RestoreTarget,
): Promise<RestoreReport> {
  const snapshot = chooseSnapshot(
    await listSnapshots(bucket, sourceShard),
    target,
  );
  let snapshotRows = 0;
  if (snapshot !== null) {
    const prefix = `${snapshotPrefix(sourceShard)}${snapshot.id ?? pad(snapshot.startLsn)}/`;
    for (let part = 0; part < snapshot.parts; part++) {
      const rows = parseNdjson<TableRow>(
        await readObject(bucket, `${prefix}part-${pad(part)}.ndjson`),
      );
      transaction(() => rows.forEach((row) => applyRow(sql, row)));
      snapshotRows += rows.length;
    }
  }

  let applied = snapshot?.startLsn ?? 0;
  let replayedRecords = 0;
  let reachedTarget = false;
  for (const segment of await listSegments(bucket, sourceShard)) {
    if (reachedTarget) {
      break;
    }
    if (segment.last <= applied) {
      continue;
    }
    const records = parseNdjson<ChangeRecord>(
      await readObject(bucket, segment.key),
    );
    transaction(() => {
      for (const record of records) {
        if (record.lsn <= applied) {
          continue;
        }
        if (isBeyond(record, target)) {
          reachedTarget = true;
          return;
        }
        if (record.lsn !== applied + 1) {
          throw new DomainError(
            "backup_incomplete",
            `the change log of ${sourceShard} is missing LSN ${applied + 1}`,
          );
        }
        applyChange(sql, record);
        applied = record.lsn;
        replayedRecords += 1;
      }
    });
  }

  if (snapshot !== null && applied < snapshot.endLsn) {
    throw new DomainError(
      "backup_incomplete",
      `the change log of ${sourceShard} ends at LSN ${applied}, before the snapshot's end ${snapshot.endLsn}`,
    );
  }
  return {
    snapshotStartLsn: snapshot?.startLsn ?? null,
    snapshotRows,
    replayedRecords,
    restoredLsn: applied,
  };
}
