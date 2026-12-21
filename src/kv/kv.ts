/**
 * The versioned key-value store of one shard, as plain functions over
 * SQLite.
 *
 * Model
 *  - Every slot has a commit sequence: a counter that goes up by one with
 *    each commit that touches the slot. Ordering uses this counter, never
 *    the wall clock.
 *  - A commit writes one or more keys of ONE slot atomically. Every key it
 *    writes gets the commit's sequence number as its version.
 *  - Old versions are kept for a while (multi-version concurrency control).
 *    A reader that names a sequence number sees the slot exactly as it was
 *    after that commit: a snapshot. Readers never block writers.
 *
 * What this prevents
 *  - Lost update. Two clients read a key at version 5 and both write. With
 *    a conditional write ("only if still version 5") the second one is
 *    refused instead of silently overwriting the first.
 *  - Write skew. Two transactions each read two keys and each write a
 *    DIFFERENT one, breaking a rule that spans both. A commit lists the
 *    versions of everything it read, including keys it does not write, and
 *    is refused if any of them changed. Only one of the two can commit.
 *
 * Why one slot per commit
 *  A slot is the unit that lives on one shard and moves as a whole. Keys in
 *  one slot are therefore always together, so a commit over them is one
 *  local SQLite transaction, and their history and sequence travel with
 *  them. Clients choose which keys share a slot with a hash tag: keys with
 *  the same "{tag}" always land in the same slot (see partition.ts).
 *
 * Concurrency
 *  Every function here is synchronous and runs inside `transactionSync`,
 *  so the validation of the read set and the writes that depend on it can
 *  never be interleaved with another commit. There must never be an
 *  `await` in this module.
 */

import { DomainError, type ErrorCode } from "../core/errors";
import type { Migration } from "../core/migrations";
import { slotOf } from "../slots/partition";
import { findSlot, requireOwned, requireServes } from "../slots/ownership";
import { validateId, validateKey, validateValue } from "../core/validation";
import { MAX_CHANGESET_TTL_SECONDS } from "../core/limits";

/** A key as a reader sees it. `value` and `version` are null when absent. */
export interface KvItem {
  readonly key: string;
  /**
   * The value. For a large value (see `blob`) this is the empty string and
   * the bytes are in R2.
   */
  readonly value: string | null;
  /** The sequence number of the commit that wrote this value. */
  readonly version: number | null;
  /** When the value expires, in milliseconds since the epoch; null never. */
  readonly expiresAt?: number | null;
  /** A large value's reference in R2 (see large-values.ts); null otherwise. */
  readonly blob?: string | null;
}

/** A consistent view of some keys of one slot. */
export interface KvSnapshot {
  /** The slot sequence the items were read at. */
  readonly snapshot: number;
  readonly items: readonly KvItem[];
}

/** One key a transaction read, and the version it saw (null = absent). */
export interface KvRead {
  readonly key: string;
  readonly version: number | null;
  /**
   * For an absent key (`version` null): the slot sequence it was read
   * absent at. The commit then also requires that nothing wrote the key
   * after it, not even a write deleted again since (see
   * {@link writtenSince}). Absent: absent now is enough, as before.
   */
  readonly since?: number;
}

/** One key a transaction writes. A null value deletes the key. */
export interface KvWrite {
  readonly key: string;
  readonly value: string | null;
  /** When the written value expires, in milliseconds; absent or null never. */
  readonly expiresAt?: number | null;
  /** A large value's reference in R2; `value` is then "". */
  readonly blob?: string | null;
}

/** A transaction to commit against one slot. */
export interface KvCommit {
  /** Everything read, including keys that are not written. */
  readonly reads: readonly KvRead[];
  readonly writes: readonly KvWrite[];
  /**
   * Makes the commit safe to retry, and applied at most once. Stored with
   * the result in the same transaction as the writes; a retry (or a
   * duplicated delivery) returns that result instead of writing again.
   *
   * Every commit has one. That includes a plain, unconditional put: applied
   * twice with another client's write in between, it would silently undo
   * that write.
   */
  readonly idempotencyKey: string;
  /**
   * A digest of the request, so that reuse of an idempotency key for a
   * different commit is detected. Computed by the Worker.
   */
  readonly fingerprint: string;
  /**
   * The client that sent the commit, as it authenticated (attribution,
   * THREAT-MODEL.md I28): recorded with every version it writes. Set by
   * the Worker from authentication alone, never from the request body.
   * Absent from older Workers, and for writes no client made: null.
   */
  readonly by?: string | null;
  /**
   * A summary kept with the commit's idempotency record, for a replay to
   * answer from (an undo's plan, routes/undo.ts): stored only when the
   * commit is applied, never for a replay. Absent from older Workers and
   * from other commits: none.
   */
  readonly note?: string;
}

/** The result of a commit. */
export interface KvCommitOutcome {
  /** The slot sequence of this commit; the new version of every key written. */
  readonly snapshot: number;
  /** True when this was a retry of an already committed transaction. */
  readonly replayed: boolean;
  /**
   * For a commit that writes one key: whether that key had a live value
   * just before the commit. Stored with the idempotency record, so a replay
   * reports what the original write found even after the old version has
   * been garbage-collected. Null for other commits, and for records stored
   * before this was kept.
   */
  readonly existedBefore: boolean | null;
}

/** Most keys one commit may read. */
export const MAX_TXN_READS = 64;
/** Most keys one commit may write. */
export const MAX_TXN_WRITES = 16;
/** Most keys one snapshot read may ask for. */
export const MAX_READ_KEYS = 64;
/** Most keys one prefix scan returns per page. */
export const MAX_SCAN_LIMIT = 1_000;
/**
 * Most bytes of values one scan page carries; the page ends early beyond
 * it (always with at least one item), and `next` continues it.
 */
export const SCAN_PAGE_BYTES = 1024 * 1024;
/**
 * Most keys one scan page looks at, live or not. Deleted and expired keys
 * are skipped, and a prefix of many could otherwise keep one request (and
 * the Durable Object) busy for as long as it takes to skip them all; at
 * this many the page ends, even short or empty, and `next` continues it.
 */
export const SCAN_MAX_ROWS = 10_000;

/**
 * How long a superseded version (and so the snapshots that need it) is
 * kept, in milliseconds. Long enough for a client to read a snapshot and
 * come back with a commit; short enough that history does not pile up.
 * Wall-clock time is used only for this expiry, never for ordering.
 */
export const VERSION_RETENTION_MS = 5 * 60 * 1_000;

/**
 * How long the idempotency record of a commit is kept when the CLIENT chose
 * the key, in milliseconds: the window in which the client may retry.
 */
export const CLIENT_KEY_RETENTION_MS = 24 * 60 * 60 * 1_000;

/**
 * Prefix of the keys the Worker generates for single-key writes that came
 * without an `Idempotency-Key` header. They only protect the Worker's own
 * retries of one HTTP request, which are over within seconds.
 */
export const AUTO_KEY_PREFIX = "auto:";

/**
 * Prefix of the idempotency keys stored for a client with key prefixes:
 * `@<client>:<key>` or `@<client>.<digest>` (`storedIdempotencyKey`,
 * scope.ts).
 */
export const CLIENT_KEY_PREFIX = "@";

/**
 * Checks an Idempotency-Key sent by a client for a key-value write or a
 * transaction. Two prefixes are reserved:
 *  - `auto:` for keys the Worker makes up itself, which are kept only
 *    minutes: a client key with it would lose its day of protection;
 *  - `@` for the keys stored for clients with key prefixes: a key sent as
 *    `@shop:order-1` by a token whose keys are stored as sent would be the
 *    very record client `shop` keeps for its `order-1`.
 *
 * @throws DomainError `invalid_request`.
 */
export function validateClientIdempotencyKey(
  key: unknown,
): asserts key is string {
  validateId(key, "Idempotency-Key");
  for (const reserved of [AUTO_KEY_PREFIX, CLIENT_KEY_PREFIX]) {
    if (key.startsWith(reserved)) {
      throw new DomainError(
        "invalid_request",
        `Idempotency-Key must not start with "${reserved}"; that prefix is reserved`,
      );
    }
  }
}

/** How long the record of a Worker-generated key is kept, in milliseconds. */
export const AUTO_KEY_RETENTION_MS = 5 * 60 * 1_000;

/**
 * Most rows one commit cleans up afterwards. Garbage collection piggybacks
 * on writes, a bounded bit at a time, so it needs no alarm of its own and
 * can never make one request slow.
 */
const GC_BATCH_ROWS = 64;

/** Schema of the versioned key-value store. */
export const KV_MIGRATION_STATEMENTS: Migration["statements"] = [
  // One row per version of a key. `value` NULL is a tombstone (the key was
  // deleted by that commit). `superseded_seq` NULL marks the current
  // version; otherwise it is the commit that replaced this one, which is
  // exactly the first snapshot that no longer sees it.
  `CREATE TABLE kv_versions (
     key TEXT NOT NULL,
     seq INTEGER NOT NULL,
     slot INTEGER NOT NULL,
     value TEXT,
     written_at INTEGER NOT NULL,
     superseded_seq INTEGER,
     superseded_at INTEGER,
     PRIMARY KEY (key, seq)
   ) WITHOUT ROWID`,
  "CREATE INDEX kv_versions_by_slot ON kv_versions (slot, key, seq)",
  // Per-slot commit sequence, and the oldest snapshot still readable.
  `CREATE TABLE kv_slots (
     slot INTEGER PRIMARY KEY,
     seq INTEGER NOT NULL,
     snapshot_floor INTEGER NOT NULL
   )`,
  // Idempotency records of multi-key commits.
  `CREATE TABLE kv_commits (
     slot INTEGER NOT NULL,
     idempotency_key TEXT NOT NULL,
     fingerprint TEXT NOT NULL,
     seq INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     PRIMARY KEY (slot, idempotency_key)
   ) WITHOUT ROWID`,
];

/**
 * Shard migration 36: the notes a commit keeps beside its idempotency
 * record (KvCommit.note: an undo's plan, for its replay). Expand only: a
 * new table, which code from before never reads. Not logged and not
 * moved with a slot: a note is a convenience of a replay, which plans
 * again without one, as before (routes/undo.ts). A note goes once the
 * record would (CLIENT_KEY_RETENTION_MS), deleted by the next note's
 * commit on the shard, or with its slot (slot-data.ts purgeSlot).
 */
export const KV_COMMIT_NOTES_MIGRATION_STATEMENTS: Migration["statements"] = [
  `CREATE TABLE kv_commit_notes (
     slot INTEGER NOT NULL,
     idempotency_key TEXT NOT NULL,
     fingerprint TEXT NOT NULL,
     note TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     PRIMARY KEY (slot, idempotency_key)
   ) WITHOUT ROWID`,
  "CREATE INDEX kv_commit_notes_by_expiry ON kv_commit_notes (expires_at)",
];

/**
 * Shard migration 38: holds on keys a change set staged as absent
 * (holdAbsent). While a hold stands, garbage collection keeps every
 * tombstone or expired value of the key written after `since`, so a
 * commit can tell "never written since" from "written and deleted again"
 * (writtenSince). Expand only: a new table, which code from before never
 * reads; under it a hold protects nothing, and the commit check, finding
 * the slot's floor above `since`, refuses rather than guess. Not logged
 * and not backed up (a hold is a fact about this shard's own garbage
 * collection): it is dropped with its slot or its range (slot-data.ts
 * purgeSlot, purgeRange), and swept by a later hold once past `until`.
 * Moved with a slot only for the keys of its branches (importAbsentHold).
 */
export const ABSENT_HOLDS_MIGRATION_STATEMENTS: Migration["statements"] = [
  `CREATE TABLE kv_absent_holds (
     key TEXT PRIMARY KEY,
     slot INTEGER NOT NULL,
     since INTEGER NOT NULL,
     until INTEGER NOT NULL
   ) WITHOUT ROWID`,
  "CREATE INDEX kv_absent_holds_by_slot ON kv_absent_holds (slot, until)",
];

/**
 * How long past a change set's own expiry its holds stand: the approval
 * can come at the last moment, and its commit then runs from the alarm,
 * retried. A commit later still is checked without the hold (refused once
 * the slot's floor passed `since`).
 */
export const ABSENT_HOLD_GRACE_MS = 24 * 60 * 60 * 1_000;

/** The latest a hold may stand: the longest change set, and its grace. */
export const MAX_ABSENT_HOLD_MS =
  MAX_CHANGESET_TTL_SECONDS * 1_000 + ABSENT_HOLD_GRACE_MS;

/**
 * Holds each of `keys` (of `slot`) that is absent at `since` until
 * `until`: garbage collection keeps every version of it written after
 * `since` (collectGarbage), which writtenSince needs. Repeating it, or
 * holding a key held already, keeps the earliest `since` and the latest
 * `until`; a hold already past its time kept nothing since it ended, so
 * it is replaced, not widened. Sweeps some of the slot's expired holds.
 *
 * A new hold needs a `since` at or above the slot's floor: below it,
 * versions written since may be gone already, and it could prove nothing.
 * A standing one from `since` or before kept them all whatever the floor
 * did, so it is extended there too.
 */
export function holdAbsent(
  sql: SqlStorage,
  slot: number,
  keys: readonly string[],
  since: number,
  until: number,
  now: number,
): void {
  const provable = since >= readSlotMeta(sql, slot).snapshotFloor;
  // Holds past their time keep nothing (collectGarbage, writtenSince
  // compare `until`); the next hold sweeps some, so that writes pay
  // nothing for them.
  sql.exec(
    `DELETE FROM kv_absent_holds WHERE key IN (
       SELECT key FROM kv_absent_holds WHERE slot = ? AND until <= ? LIMIT ?
     )`,
    slot,
    now,
    GC_BATCH_ROWS,
  );
  for (const key of keys) {
    if (provable) {
      putHold(sql, slot, key, since, until, now);
    } else {
      sql.exec(
        `UPDATE kv_absent_holds SET until = MAX(until, ?)
         WHERE key = ? AND since <= ? AND until > ?`,
        until,
        key,
        since,
        now,
      );
    }
  }
}

/** Stores a hold that is known to keep every version since `since`. */
function putHold(
  sql: SqlStorage,
  slot: number,
  key: string,
  since: number,
  until: number,
  now: number,
): void {
  sql.exec(
    `INSERT INTO kv_absent_holds (key, slot, since, until) VALUES (?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE
       SET slot = excluded.slot,
           since = CASE WHEN until <= ? THEN excluded.since
                        ELSE MIN(since, excluded.since) END,
           until = MAX(until, excluded.until)`,
    key,
    slot,
    since,
    until,
    now,
  );
}

/** A hold in transit with a slot (holdAbsent). */
export interface AbsentHold {
  readonly since: number;
  readonly until: number;
}

/** The hold standing on `key` that keeps what was written after `since`. */
export function standingHold(
  sql: SqlStorage,
  key: string,
  since: number,
  now: number,
): AbsentHold | null {
  return (
    sql
      .exec<{ since: number; until: number }>(
        "SELECT since, until FROM kv_absent_holds WHERE key = ? AND since <= ? AND until > ?",
        key,
        since,
        now,
      )
      .toArray()[0] ?? null
  );
}

/**
 * Takes over a hold that stood on a slot's source when it was frozen
 * (branches.ts importBranches), whatever the slot's floor is: the source
 * kept every version of the key written after `since`, and the move
 * copied every version the source had, so the hold proves here what it
 * proved there. Only from a move's or a carve's frozen pass, whose copy
 * is whole by then and is not served, or collected, before it is.
 */
export function importAbsentHold(
  sql: SqlStorage,
  slot: number,
  key: string,
  hold: AbsentHold,
  now: number,
): void {
  if (hold.until > now) {
    const until = Math.min(hold.until, now + MAX_ABSENT_HOLD_MS);
    putHold(sql, slot, key, hold.since, until, now);
  }
}

/**
 * Whether `key`, absent at slot sequence `since`, may have been written
 * after it: a version of it above `since` (a value, or a tombstone of a
 * write deleted again), or, with none left and no hold that kept them,
 * a floor above `since` (garbage collection may have removed them).
 */
export function writtenSince(
  sql: SqlStorage,
  key: string,
  since: number,
  now: number,
): boolean {
  const latest = sql
    .exec<{ seq: number | null }>(
      "SELECT MAX(seq) AS seq FROM kv_versions WHERE key = ?",
      key,
    )
    .one().seq;
  if (latest !== null && latest > since) {
    return true;
  }
  const held = standingHold(sql, key, since, now) !== null;
  return !held && readSlotMeta(sql, slotOf(key)).snapshotFloor > since;
}

/** Expired notes the next note's commit deletes, at most. */
const NOTE_GC_BATCH = 16;

/**
 * The record of an applied commit with key `idempotencyKey` in the slot
 * of `key` (which this shard must serve), and the note it was applied
 * with: null when there is no such record (never applied, or expired),
 * or its fingerprint is another's; `note` null when none was kept (a
 * commit by an older Worker, a slot moved or restored since).
 */
export function findCommitNote(
  sql: SqlStorage,
  key: string,
  idempotencyKey: string,
  fingerprint: string,
  now: number,
): { readonly seq: number; readonly note: string | null } | null {
  const slot = slotOf(key);
  requireOwned(sql, slot, [key]);
  const row = sql
    .exec<{ seq: number; fingerprint: string; note: string | null }>(
      `SELECT c.seq AS seq, c.fingerprint AS fingerprint, n.note AS note
       FROM kv_commits AS c
       LEFT JOIN kv_commit_notes AS n
         ON n.slot = c.slot AND n.idempotency_key = c.idempotency_key
           AND n.fingerprint = c.fingerprint
       WHERE c.slot = ? AND c.idempotency_key = ? AND c.expires_at >= ?`,
      slot,
      idempotencyKey,
      now,
    )
    .toArray()[0];
  if (row === undefined || row.fingerprint !== fingerprint) {
    return null;
  }
  return { seq: row.seq, note: row.note };
}

/**
 * The prefix of a settled key's stand-in fingerprint (settleCommitKey):
 * no Worker's fingerprint starts with it (they are hex digests).
 */
export const SETTLED_FINGERPRINT_PREFIX = "settled:";

/**
 * Settles, durably, whether the one-slot commit `fingerprint` under
 * `idempotencyKey` (in the slot of `key`, which this shard must serve) is
 * in: true when its record is here; otherwise it never will be, as this
 * records a stand-in under the key (a fingerprint no commit has, with no
 * write), so that the commit, should it still arrive (sent before, still
 * on its way), is refused `idempotency_conflict` and writes nothing. For
 * a change set whose proposer is suspended (coordinator/changesets.ts
 * settleRefused, THREAT-MODEL.md I64). Asked again, it answers the
 * same. The stand-in is an idempotency record like any: logged, moved
 * with its slot, kept CLIENT_KEY_RETENTION_MS.
 */
export function settleCommitKey(
  sql: SqlStorage,
  key: string,
  idempotencyKey: string,
  fingerprint: string,
  now: number,
): boolean {
  const slot = slotOf(key);
  requireOwned(sql, slot, [key]);
  dropExpiredRecord(sql, slot, idempotencyKey, now);
  const row = sql
    .exec<{ fingerprint: string }>(
      "SELECT fingerprint FROM kv_commits WHERE slot = ? AND idempotency_key = ?",
      slot,
      idempotencyKey,
    )
    .toArray()[0];
  if (row !== undefined) {
    return row.fingerprint === fingerprint;
  }
  sql.exec(
    `INSERT INTO kv_commits (slot, idempotency_key, fingerprint, seq, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
    slot,
    idempotencyKey,
    `${SETTLED_FINGERPRINT_PREFIX}${fingerprint}`,
    readSlotMeta(sql, slot).seq,
    now + CLIENT_KEY_RETENTION_MS,
  );
  return false;
}

/** Keeps a commit's note beside its record; drops some expired ones. */
function keepNote(
  sql: SqlStorage,
  slot: number,
  commit: KvCommit,
  expiresAt: number,
  now: number,
): void {
  if (commit.note === undefined) {
    return;
  }
  sql.exec(
    `DELETE FROM kv_commit_notes WHERE (slot, idempotency_key) IN (
       SELECT slot, idempotency_key FROM kv_commit_notes
       WHERE expires_at < ? ORDER BY expires_at LIMIT ?)`,
    now,
    NOTE_GC_BATCH,
  );
  sql.exec(
    `INSERT OR REPLACE INTO kv_commit_notes
       (slot, idempotency_key, fingerprint, note, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
    slot,
    commit.idempotencyKey,
    commit.fingerprint,
    commit.note,
    expiresAt,
  );
}

/**
 * Whether the one key a single-key commit wrote existed before it (see
 * KvCommitOutcome.existedBefore). Null for multi-key commits and old rows.
 */
export const KV_COMMIT_EXISTED_MIGRATION_STATEMENTS: Migration["statements"] = [
  "ALTER TABLE kv_commits ADD COLUMN existed INTEGER",
];

/**
 * Shard migration 15: expiring keys, large values in R2, the slots a
 * multi-slot commit spans (for consistent restores), and the R2 objects of
 * large values waiting to be deleted.
 */
export const KV_V15_MIGRATION_STATEMENTS: Migration["statements"] = [
  "ALTER TABLE kv_versions ADD COLUMN expires_at INTEGER",
  "ALTER TABLE kv_versions ADD COLUMN blob TEXT",
  `CREATE INDEX kv_versions_by_expiry ON kv_versions (expires_at)
     WHERE expires_at IS NOT NULL AND superseded_seq IS NULL`,
  "ALTER TABLE kv_commits ADD COLUMN peers TEXT",
  "ALTER TABLE kv_locks ADD COLUMN expires_at INTEGER",
  // Not shard data: never logged, never moved with a slot.
  `CREATE TABLE blob_trash (
     blob TEXT PRIMARY KEY,
     delete_after INTEGER NOT NULL
   ) WITHOUT ROWID`,
  "CREATE INDEX blob_trash_by_time ON blob_trash (delete_after)",
];

/**
 * How long the R2 object of a large value outlives the last version that
 * referred to it, in milliseconds: longer than the backups' retention
 * window (BACKUP_RETENTION_MS, src/backup/backup.ts), so a restore to any point
 * inside it finds every large value it needs. History in R2 can reach
 * further back (pruning follows snapshots), but a restore to a state
 * replaced more than the window ago is refused (`restoreFromBackup`).
 */
export const BLOB_GRACE_MS = 32 * 24 * 60 * 60 * 1_000;

/**
 * Shard migration 17: finds the versions and trash entries of one R2
 * object by its id (what follows the first ":" of a reference, see
 * large-values.ts), for the Directory's orphan sweep (orphan-sweep.ts) and
 * for the questions a promotion's heirs are asked. Without them each
 * question is a scan of the whole table. The expression is spelled out
 * here, not shared: a migration must never change, and the queries in
 * {@link blobIdInUse} match it exactly so that SQLite uses the indexes.
 */
export const BLOB_ID_MIGRATION_STATEMENTS: Migration["statements"] = [
  `CREATE INDEX kv_versions_by_blob_id
     ON kv_versions (substr(blob, instr(blob, ':') + 1))
     WHERE blob IS NOT NULL`,
  `CREATE INDEX blob_trash_by_blob_id
     ON blob_trash (substr(blob, instr(blob, ':') + 1))`,
];

/**
 * Shard migration 24: indexes for garbage collection (superseded versions,
 * tombstones, expired commit records) and prefix-scan write-lock checks.
 */
export const KV_GC_INDEX_MIGRATION_STATEMENTS: Migration["statements"] = [
  `CREATE INDEX IF NOT EXISTS kv_versions_by_superseded
     ON kv_versions (slot, superseded_at)
     WHERE superseded_at IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS kv_versions_by_tombstone
     ON kv_versions (slot, written_at)
     WHERE superseded_seq IS NULL AND value IS NULL`,
  `CREATE INDEX IF NOT EXISTS kv_commits_by_expiry
     ON kv_commits (slot, expires_at)`,
  `CREATE INDEX IF NOT EXISTS kv_locks_by_slot_mode_key
     ON kv_locks (slot, mode, key)`,
];

/**
 * Shard migration 25: the versions of a slot in commit order, for the
 * change feed (readChanges). The index holds the key too (the primary key
 * of a WITHOUT ROWID table), so the feed tells which rows are under its
 * prefix without reading them.
 */
export const KV_CHANGES_INDEX_MIGRATION_STATEMENTS: Migration["statements"] = [
  `CREATE INDEX IF NOT EXISTS kv_versions_by_slot_seq
       ON kv_versions (slot, seq)`,
];

/**
 * Shard migration 40: the current versions of a slot with a time-to-live,
 * by expiry, for the collection every write runs (collectGarbage). Without
 * it that query reads every version of the slot, or every expiring
 * version of the shard.
 */
export const KV_SLOT_EXPIRY_INDEX_MIGRATION_STATEMENTS: Migration["statements"] =
  [
    `CREATE INDEX IF NOT EXISTS kv_versions_by_slot_expiry
       ON kv_versions (slot, expires_at)
       WHERE expires_at IS NOT NULL AND superseded_seq IS NULL`,
  ];

/**
 * Whether this shard still needs the R2 object `id`: a version it keeps
 * refers to it (current, superseded or past its time-to-live, in any slot
 * it holds rows for), or it waits out its grace period in the trash.
 */
export function blobIdInUse(sql: SqlStorage, id: string): boolean {
  return (
    sql
      .exec(
        `SELECT 1 FROM kv_versions
         WHERE blob IS NOT NULL AND substr(blob, instr(blob, ':') + 1) = ?
         UNION ALL
         SELECT 1 FROM blob_trash WHERE substr(blob, instr(blob, ':') + 1) = ?
         LIMIT 1`,
        id,
        id,
      )
      .toArray().length > 0
  );
}

/** A slot's commit sequence and snapshot floor. */
export interface KvSlotMeta {
  readonly seq: number;
  /** Snapshots below this have lost versions to garbage collection. */
  readonly snapshotFloor: number;
}

/** Reads a slot's sequence state; zeros for a slot never written to. */
export function readSlotMeta(sql: SqlStorage, slot: number): KvSlotMeta {
  const row = sql
    .exec<{
      seq: number;
      snapshot_floor: number;
    }>("SELECT seq, snapshot_floor FROM kv_slots WHERE slot = ?", slot)
    .toArray()[0];
  return row === undefined
    ? { seq: 0, snapshotFloor: 0 }
    : { seq: row.seq, snapshotFloor: row.snapshot_floor };
}

/** Stores a slot's sequence state. Also used when a slot is imported. */
export function writeSlotMeta(
  sql: SqlStorage,
  slot: number,
  meta: KvSlotMeta,
): void {
  sql.exec(
    `INSERT INTO kv_slots (slot, seq, snapshot_floor) VALUES (?, ?, ?)
     ON CONFLICT (slot) DO UPDATE
       SET seq = excluded.seq, snapshot_floor = excluded.snapshot_floor`,
    slot,
    meta.seq,
    meta.snapshotFloor,
  );
}

/**
 * Validates keys and returns the one slot they all belong to.
 * @throws DomainError `invalid_request` for a bad key or no keys;
 *   `keys_not_colocated` when the keys span slots.
 */
export function commonSlot(keys: readonly string[]): number {
  const [first, ...rest] = keys;
  if (first === undefined) {
    throw new DomainError("invalid_request", "at least one key is required");
  }
  keys.forEach(validateKey);
  const slot = slotOf(first);
  if (rest.some((key) => slotOf(key) !== slot)) {
    throw new DomainError(
      "keys_not_colocated",
      "all keys of one transaction or snapshot must share a slot; give them the same {hash tag}",
    );
  }
  return slot;
}

/** One stored version of a key. */
type VersionRow = {
  seq: number;
  value: string | null;
  expires_at: number | null;
  blob: string | null;
};

/** The version of `key` visible at `snapshot`, tombstones included. */
function versionAt(
  sql: SqlStorage,
  key: string,
  snapshot: number,
): VersionRow | null {
  return (
    sql
      .exec<VersionRow>(
        `SELECT seq, value, expires_at, blob FROM kv_versions
         WHERE key = ? AND seq <= ? ORDER BY seq DESC LIMIT 1`,
        key,
        snapshot,
      )
      .toArray()[0] ?? null
  );
}

/**
 * Whether a stored version is a live value at time `now`. A tombstone, or
 * a value past its expiry, reads as "absent": no value and no version.
 * Expiry follows the wall clock, as a time-to-live must.
 */
function isLive(row: VersionRow | null, now: number): row is VersionRow {
  return (
    row !== null &&
    row.value !== null &&
    (row.expires_at === null || row.expires_at > now)
  );
}

/** The reader's view of one stored version. */
function itemOf(key: string, row: VersionRow | null, now: number): KvItem {
  if (!isLive(row, now)) {
    return { key, value: null, version: null };
  }
  // The optional fields only when set, so an ordinary value reads as it
  // always did.
  return {
    key,
    value: row.value,
    version: row.seq,
    ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
    ...(row.blob === null ? {} : { blob: row.blob }),
  };
}

/**
 * Whether `key` had a live (non-deleted) value just before commit `seq`.
 * Lets a replayed write report what the original write saw.
 */
export function liveBefore(
  sql: SqlStorage,
  key: string,
  seq: number,
  now: number,
): boolean {
  return isLive(versionAt(sql, key, seq - 1), now);
}

/** A key's latest item in its slot, with no ownership or lock checks. */
export function latestItem(sql: SqlStorage, key: string, now: number): KvItem {
  return itemAt(sql, key, readSlotMeta(sql, slotOf(key)).seq, now);
}

function itemAt(
  sql: SqlStorage,
  key: string,
  snapshot: number,
  now: number,
): KvItem {
  return itemOf(key, versionAt(sql, key, snapshot), now);
}

/**
 * Refuses to read keys a multi-slot transaction is committing (kv/txn.ts):
 * a reader waits (the Worker retries `key_locked`) until every part of it
 * is applied, so a reader that has seen one part of a transaction, on any
 * slot, can never then read a key of another part from before it.
 * @throws DomainError `key_locked`.
 */
function assertNotBeingWritten(sql: SqlStorage, keys: readonly string[]) {
  for (const key of keys) {
    const locked = sql
      .exec(
        "SELECT 1 FROM kv_locks WHERE key = ? AND mode = 'write' LIMIT 1",
        key,
      )
      .toArray();
    if (locked.length > 0) {
      throw new DomainError(
        "key_locked",
        `key ${key} is being written by a transaction; retry shortly`,
      );
    }
  }
}

/** Options of a read. */
export interface ReadOptions {
  /** The current time, for expiry. */
  readonly now: number;
  /**
   * Whether to wait for (refuse with `key_locked`) keys a multi-slot
   * transaction is committing. True for every client read; false for the
   * shard's own look at a key inside a write.
   */
  readonly waitForCommits: boolean;
  /** Allow reading a slot in `exporting` state (for restored copies). */
  readonly allowExporting?: boolean;
}

/**
 * Reads keys of one slot at one snapshot.
 *
 * @param snapshot the slot sequence to read at, or null for "now".
 * @throws DomainError `invalid_request` for a snapshot from the future,
 *   `snapshot_expired` when its versions have been collected, and
 *   `keys_not_colocated`, `stale_map` or `slot_migrating`.
 */
export function readKeys(
  sql: SqlStorage,
  keys: readonly string[],
  snapshot: number | null,
  options: ReadOptions,
  // The batch read checks its own, larger limit before it gets here.
  maxKeys = MAX_READ_KEYS,
): KvSnapshot {
  if (keys.length > maxKeys) {
    throw new DomainError(
      "invalid_request",
      `at most ${maxKeys} keys can be read at once`,
    );
  }
  const slot = commonSlot(keys);
  requireOwned(sql, slot, keys);
  // A read at a named snapshot is of the past: a transaction still being
  // committed lands at a later sequence, so it need not wait.
  if (options.waitForCommits && snapshot === null) {
    assertNotBeingWritten(sql, keys);
  }
  const meta = readSlotMeta(sql, slot);
  const at = snapshotFor(meta, snapshot);
  return {
    snapshot: at,
    items: keys.map((key) => itemAt(sql, key, at, options.now)),
  };
}

/**
 * The snapshot a read is served at: `requested`, or the slot's latest.
 * @throws DomainError `invalid_request` for one from the future,
 *   `snapshot_expired` for one whose versions are collected.
 */
function snapshotFor(meta: KvSlotMeta, requested: number | null): number {
  const at = requested ?? meta.seq;
  if (!Number.isSafeInteger(at) || at < 0 || at > meta.seq) {
    throw new DomainError(
      "invalid_request",
      `snapshot must be an integer between 0 and ${meta.seq}`,
    );
  }
  if (at < meta.snapshotFloor) {
    throw new DomainError(
      "snapshot_expired",
      `snapshot ${at} is older than the oldest retained snapshot ${meta.snapshotFloor}`,
    );
  }
  return at;
}

/** One page of a prefix scan. */
export interface KvScanPage extends KvSnapshot {
  /**
   * The key to continue after (with the same snapshot); null at the end.
   * Not always a listed key: a page that stopped among deleted keys ends
   * at the last one it looked at.
   */
  readonly next: string | null;
}

/**
 * The smallest string greater than every string that starts with
 * `prefix`, or null when there is none (a prefix of only U+10FFFF).
 */
export function prefixUpperBound(prefix: string): string | null {
  const points = Array.from(prefix);
  while (points.length > 0) {
    const last = (points.pop() as string).codePointAt(0) as number;
    if (last < 0x10ffff) {
      // Skip the surrogate range: SQLite compares UTF-8 bytes, in which
      // code point order holds for every scalar value.
      const next = last + 1 === 0xd800 ? 0xe000 : last + 1;
      return points.join("") + String.fromCodePoint(next);
    }
  }
  return null;
}

/**
 * Compares two keys in the order SQLite stores them: by UTF-8 bytes, which
 * is code point order. JavaScript's `<` compares UTF-16 code units and puts
 * a key with a character above U+FFFF (a surrogate pair) before one with a
 * character in U+E000..U+FFFF; SQLite puts it after. Any JavaScript
 * comparison of keys against SQLite-ordered data must use this.
 * @returns negative, zero or positive, like a sort comparator.
 */
export function compareKeys(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index++) {
    const x = a.charCodeAt(index);
    const y = b.charCodeAt(index);
    if (x !== y) {
      return codeUnitRank(x) - codeUnitRank(y);
    }
  }
  return a.length - b.length;
}

/** Moves surrogates (U+D800..U+DFFF) above U+E000..U+FFFF. */
function codeUnitRank(unit: number): number {
  if (unit >= 0xe000) {
    return unit - 0x800;
  }
  return unit >= 0xd800 ? unit + 0x2000 : unit;
}

/**
 * The slot every key starting with `prefix` lives in: the prefix must
 * contain a whole hash tag, `{...}`, so that all such keys share it.
 * @throws DomainError `invalid_request` otherwise.
 */
export function prefixSlot(prefix: string): number {
  const open = prefix.indexOf("{");
  const close = open === -1 ? -1 : prefix.indexOf("}", open + 1);
  if (close <= open + 1) {
    throw new DomainError(
      "invalid_request",
      "a prefix must include a whole {hash tag}, for example {user:42}:, so that its keys live together",
    );
  }
  return slotOf(prefix);
}

/**
 * Lists the live keys of one slot that start with `prefix`, in key order,
 * after `after`, at one snapshot. Consecutive pages read with the snapshot
 * of the first see one consistent state (for five minutes). A page looks
 * at no more than `maxRows` keys, deleted and expired ones included, so a
 * page can be short, or empty, and still have a `next`.
 *
 * @param withValues false to list keys and versions only.
 * @throws DomainError as {@link readKeys}, and `key_locked` while a
 *   multi-slot transaction is writing a key in the range.
 */
export function scanKeys(
  sql: SqlStorage,
  scan: {
    readonly prefix: string;
    readonly after: string | null;
    readonly limit: number;
    readonly snapshot: number | null;
    readonly withValues: boolean;
  },
  options: ReadOptions,
  maxRows: number = SCAN_MAX_ROWS,
): KvScanPage {
  const slot = prefixSlot(scan.prefix);
  if (
    !Number.isSafeInteger(scan.limit) ||
    scan.limit < 1 ||
    scan.limit > MAX_SCAN_LIMIT
  ) {
    throw new DomainError(
      "invalid_request",
      `limit must be between 1 and ${MAX_SCAN_LIMIT}`,
    );
  }
  // A placement's prefix never splits a scan's range (it names no hash
  // tag, the range does), so the range is checked as one key.
  if (options.allowExporting) {
    const record = findSlot(sql, slot);
    if (record?.state === "exporting") {
      requireServes(record, [scan.prefix]);
    } else {
      requireOwned(sql, slot, [scan.prefix]);
    }
  } else {
    requireOwned(sql, slot, [scan.prefix]);
  }
  const upper = prefixUpperBound(scan.prefix);
  const from =
    scan.after !== null && compareKeys(scan.after, scan.prefix) >= 0
      ? scan.after
      : null;
  if (options.waitForCommits && scan.snapshot === null) {
    const locked = (
      upper === null
        ? sql.exec(
            `SELECT 1 FROM kv_locks
             WHERE slot = ? AND mode = 'write' AND key >= ?
             LIMIT 1`,
            slot,
            scan.prefix,
          )
        : sql.exec(
            `SELECT 1 FROM kv_locks
             WHERE slot = ? AND mode = 'write' AND key >= ? AND key < ?
             LIMIT 1`,
            slot,
            scan.prefix,
            upper,
          )
    ).toArray();
    if (locked.length > 0) {
      throw new DomainError(
        "key_locked",
        "a transaction is writing keys under this prefix; retry shortly",
      );
    }
  }
  const at = snapshotFor(readSlotMeta(sql, slot), scan.snapshot);
  const items: KvItem[] = [];
  let bytes = 0;
  let more = false;
  let examined = 0;
  let lastExamined: string | null = null;
  // One row per key: the newest version at or below the snapshot. Concrete
  // bounds let SQLite use kv_versions_by_slot (slot, key, seq) directly.
  // No await happens while the cursor is open, so stopping early is safe.
  // A listing of keys alone reads no values: '' stands for a live one, so
  // a tombstone still reads as one (itemOf).
  const withValues = scan.withValues ? 1 : 0;
  const cursor =
    from !== null
      ? upper !== null
        ? sql.exec<VersionRow & { key: string }>(
            `SELECT key, seq,
               CASE WHEN ? THEN value WHEN value IS NULL THEN NULL ELSE '' END
                 AS value,
               expires_at, blob
             FROM kv_versions AS v
             WHERE slot = ? AND key > ? AND key < ? AND seq <= ?
               AND seq = (SELECT MAX(seq) FROM kv_versions
                          WHERE key = v.key AND seq <= ?)
             ORDER BY key`,
            withValues,
            slot,
            from,
            upper,
            at,
            at,
          )
        : sql.exec<VersionRow & { key: string }>(
            `SELECT key, seq,
               CASE WHEN ? THEN value WHEN value IS NULL THEN NULL ELSE '' END
                 AS value,
               expires_at, blob
             FROM kv_versions AS v
             WHERE slot = ? AND key > ? AND seq <= ?
               AND seq = (SELECT MAX(seq) FROM kv_versions
                          WHERE key = v.key AND seq <= ?)
             ORDER BY key`,
            withValues,
            slot,
            from,
            at,
            at,
          )
      : upper !== null
        ? sql.exec<VersionRow & { key: string }>(
            `SELECT key, seq,
               CASE WHEN ? THEN value WHEN value IS NULL THEN NULL ELSE '' END
                 AS value,
               expires_at, blob
             FROM kv_versions AS v
             WHERE slot = ? AND key >= ? AND key < ? AND seq <= ?
               AND seq = (SELECT MAX(seq) FROM kv_versions
                          WHERE key = v.key AND seq <= ?)
             ORDER BY key`,
            withValues,
            slot,
            scan.prefix,
            upper,
            at,
            at,
          )
        : sql.exec<VersionRow & { key: string }>(
            `SELECT key, seq,
               CASE WHEN ? THEN value WHEN value IS NULL THEN NULL ELSE '' END
                 AS value,
               expires_at, blob
             FROM kv_versions AS v
             WHERE slot = ? AND key >= ? AND seq <= ?
               AND seq = (SELECT MAX(seq) FROM kv_versions
                          WHERE key = v.key AND seq <= ?)
             ORDER BY key`,
            withValues,
            slot,
            scan.prefix,
            at,
            at,
          );
  for (const row of cursor) {
    if (examined === maxRows) {
      // Ends at the last key looked at, live or not: the next page starts
      // after it.
      more = true;
      break;
    }
    examined += 1;
    const item = itemOf(row.key, row, options.now);
    if (item.version === null) {
      lastExamined = row.key;
      continue;
    }
    if (
      items.length === scan.limit ||
      (items.length > 0 && bytes >= SCAN_PAGE_BYTES)
    ) {
      more = true;
      break;
    }
    lastExamined = row.key;
    const value = scan.withValues ? item.value : null;
    items.push({ ...item, value });
    bytes += row.key.length + (value?.length ?? 0);
  }
  return {
    snapshot: at,
    items,
    next: more ? lastExamined : null,
  };
}

/** Every key a commit (or a part of one) writes, then every key it reads. */
export function keysOf(commit: {
  readonly writes: readonly { readonly key: string }[];
  readonly reads: readonly { readonly key: string }[];
}): string[] {
  return [
    ...commit.writes.map((write) => write.key),
    ...commit.reads.map((read) => read.key),
  ];
}

export function validateCommit(commit: KvCommit): void {
  if (commit.reads.length > MAX_TXN_READS) {
    throw new DomainError(
      "invalid_request",
      `a transaction can read at most ${MAX_TXN_READS} keys`,
    );
  }
  if (commit.writes.length === 0 || commit.writes.length > MAX_TXN_WRITES) {
    throw new DomainError(
      "invalid_request",
      `a transaction must write between 1 and ${MAX_TXN_WRITES} keys`,
    );
  }
  const written = new Set(commit.writes.map((write) => write.key));
  if (written.size !== commit.writes.length) {
    throw new DomainError(
      "invalid_request",
      "a transaction may write each key only once",
    );
  }
  for (const write of commit.writes) {
    if (write.value !== null) {
      validateValue(write.value);
    }
  }
  for (const read of commit.reads) {
    if (
      read.version !== null &&
      (!Number.isSafeInteger(read.version) || read.version < 1)
    ) {
      throw new DomainError(
        "invalid_request",
        "a read version must be a positive integer, or null for an absent key",
      );
    }
    if (
      read.since !== undefined &&
      (read.version !== null ||
        !Number.isSafeInteger(read.since) ||
        read.since < 0)
    ) {
      throw new DomainError(
        "invalid_request",
        "a read's since is a slot sequence, and only for an absent key",
      );
    }
  }
  validateId(commit.idempotencyKey, "Idempotency-Key");
}

/**
 * Deletes the idempotency record of `key` in `slot` if it is past its
 * expiry. An expired record means "forgotten" whether or not garbage
 * collection, which only runs on a write to the slot, has reached it yet:
 * the parts of one multi-slot transaction are recorded in different slots,
 * and a retry after the coordinator forgot the transaction must find every
 * part's record or none of them, not just those in quiet slots.
 */
export function dropExpiredRecord(
  sql: SqlStorage,
  slot: number,
  key: string,
  now: number,
): void {
  sql.exec(
    `DELETE FROM kv_commits
     WHERE slot = ? AND idempotency_key = ? AND expires_at < ?`,
    slot,
    key,
    now,
  );
}

/** Returns the stored result of an earlier commit with the same key. */
function findReplay(
  sql: SqlStorage,
  slot: number,
  commit: KvCommit,
  now: number,
): KvCommitOutcome | null {
  const row = sql
    .exec<{
      fingerprint: string;
      seq: number;
      existed: number | null;
      expires_at: number;
    }>(
      "SELECT fingerprint, seq, existed, expires_at FROM kv_commits WHERE slot = ? AND idempotency_key = ?",
      slot,
      commit.idempotencyKey,
    )
    .toArray()[0];
  if (row === undefined) {
    return null;
  }
  if (row.expires_at < now) {
    // Past its retention: as if never recorded, and out of the way of the
    // record this commit inserts. One statement for a new key, not two.
    dropExpiredRecord(sql, slot, commit.idempotencyKey, now);
    return null;
  }
  if (row.fingerprint !== commit.fingerprint) {
    throw new DomainError(
      "idempotency_conflict",
      `idempotency key ${commit.idempotencyKey} was already used for a different transaction`,
    );
  }
  return {
    snapshot: row.seq,
    replayed: true,
    existedBefore: row.existed === null ? null : row.existed === 1,
  };
}

/**
 * Checks that every key the transaction read is still at the version it
 * saw. This is the optimistic concurrency check: nothing was locked while
 * the client was thinking, so the price is that a commit can be refused.
 */
export function validateReads(
  sql: SqlStorage,
  reads: readonly KvRead[],
  currentSeq: number,
  onMismatch: ErrorCode,
  now: number,
): void {
  for (const read of reads) {
    const current = itemAt(sql, read.key, currentSeq, now);
    if (current.version !== read.version) {
      throw new DomainError(
        onMismatch,
        `key ${read.key} is at version ${current.version ?? "none"}, not ${read.version ?? "none"}`,
      );
    }
    if (
      read.since !== undefined &&
      writtenSince(sql, read.key, read.since, now)
    ) {
      throw new DomainError(
        onMismatch,
        `key ${read.key} is absent, but was written after ${read.since}`,
      );
    }
  }
}

/**
 * Replaces the current version of one key with a new one at `seq`,
 * recording `by`, the client that wrote it (null for none known).
 */
export function writeVersion(
  sql: SqlStorage,
  slot: number,
  write: KvWrite,
  seq: number,
  now: number,
  by: string | null,
  // The key's current version, when the caller has read it already.
  known?: VersionRow | null,
): void {
  const current = known === undefined ? versionAt(sql, write.key, seq) : known;
  if (write.value === null && !isLive(current, now)) {
    // Deleting a key that does not exist (or has expired): nothing to
    // record. An expired version stays current and reads as absent.
    return;
  }
  sql.exec(
    `UPDATE kv_versions SET superseded_seq = ?, superseded_at = ?
     WHERE key = ? AND superseded_seq IS NULL`,
    seq,
    now,
    write.key,
  );
  sql.exec(
    `INSERT INTO kv_versions
       (key, seq, slot, value, written_at, expires_at, blob, written_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    write.key,
    seq,
    slot,
    write.value,
    now,
    // Never before the write itself (see collectGarbage): a value that
    // commits after its expiry reads as absent all the same.
    write.value === null ||
      write.expiresAt === undefined ||
      write.expiresAt === null
      ? null
      : Math.max(write.expiresAt, now),
    write.value === null ? null : (write.blob ?? null),
    by,
  );
}

/**
 * Deletes a bounded number of versions nobody may read any more:
 * superseded versions past their retention, current tombstones past
 * theirs, and expired idempotency records. Raising the snapshot floor in the
 * same transaction guarantees a reader is told "expired" rather than being
 * handed a view with a hole in it.
 */
export function collectGarbage(
  sql: SqlStorage,
  slot: number,
  now: number,
): void {
  // Oldest first within each key. A deleted key's tombstone and the value
  // before it can expire together; if a batch ended between them, deleting
  // the tombstone first would bring the deleted value back. In this order
  // a batch can only end with the tombstone still in place.
  const cutoff = now - VERSION_RETENTION_MS;
  // A current version past its time-to-live goes like a tombstone: it
  // reads as absent for every snapshot already, and the versions before it
  // were superseded earlier still, so they are collected first. Its
  // retention runs from the later of its expiry and its write: a write can
  // commit after the expiry it was given (a multi-slot transaction applies
  // its writes at commit, with the expiry worked out when the request was
  // parsed), and the version it replaced is kept until VERSION_RETENTION_MS
  // after that write. Collecting this one first would bring that one back.
  type GcRow = {
    key: string;
    seq: number;
    superseded_seq: number | null;
    blob: string | null;
  };
  let floor = 0;
  let collected = 0;
  const collect = (rows: readonly GcRow[]): void => {
    collected += rows.length;
    for (const row of rows) {
      sql.exec(
        "DELETE FROM kv_versions WHERE key = ? AND seq = ?",
        row.key,
        row.seq,
      );
      if (row.blob !== null) {
        trashBlob(sql, row.blob, now);
      }
      // Snapshots before the superseding commit needed this version. A
      // current one (a tombstone, a value past its time-to-live) was needed
      // by the change feed from any cursor below its own commit (see
      // readChanges): a key's only version, expired, has no predecessor
      // whose collection raised the floor to it already.
      floor = Math.max(floor, row.superseded_seq ?? row.seq);
    }
  };
  // Collect superseded versions first using kv_versions_by_superseded.
  // Current tombstones and expired values are only collected once no
  // superseded versions past retention remain in the slot, and only when
  // no older version of the same key is left at all: collecting one
  // before an older version would bring the older value back. The times
  // alone do not say so: a clock that stepped back (the object, or its
  // slot, went to another machine) can stamp a delete before the
  // version it replaced was superseded.
  collect(
    sql
      .exec<GcRow>(
        `SELECT key, seq, superseded_seq, blob FROM kv_versions
       WHERE slot = ? AND superseded_at IS NOT NULL AND superseded_at < ?
       ORDER BY superseded_at LIMIT ?`,
        slot,
        cutoff,
        GC_BATCH_ROWS,
      )
      .toArray(),
  );
  if (collected < GC_BATCH_ROWS) {
    collect(
      sql
        .exec<GcRow>(
          `SELECT key, seq, superseded_seq, blob FROM kv_versions
         WHERE slot = ? AND superseded_seq IS NULL AND value IS NULL
           AND written_at < ?
           AND NOT EXISTS (
             SELECT 1 FROM kv_absent_holds h
             WHERE h.key = kv_versions.key AND h.since < kv_versions.seq
               AND h.until > ?)
           AND NOT EXISTS (
             SELECT 1 FROM kv_versions older
             WHERE older.key = kv_versions.key
               AND older.seq < kv_versions.seq)
         ORDER BY written_at LIMIT ?`,
          slot,
          cutoff,
          now,
          GC_BATCH_ROWS - collected,
        )
        .toArray(),
    );
  }
  if (collected < GC_BATCH_ROWS) {
    collect(
      sql
        .exec<GcRow>(
          TTL_EXPIRED_SQL,
          slot,
          cutoff,
          cutoff,
          now,
          GC_BATCH_ROWS - collected,
        )
        .toArray(),
    );
  }
  if (floor > 0) {
    sql.exec(
      "UPDATE kv_slots SET snapshot_floor = MAX(snapshot_floor, ?) WHERE slot = ?",
      floor,
      slot,
    );
  }
  sql.exec(
    `DELETE FROM kv_commits WHERE (slot, idempotency_key) IN (
       SELECT slot, idempotency_key FROM kv_commits
       WHERE slot = ? AND expires_at < ? LIMIT ?
     )`,
    slot,
    now,
    GC_BATCH_ROWS,
  );
}

/**
 * A slot's current versions past their time-to-live, which collectGarbage
 * runs on every write: by kv_versions_by_slot_expiry (migration 40), so
 * it reads only the slot's expired versions. Parameters: slot, now (the
 * cutoff twice), now, limit.
 */
export const TTL_EXPIRED_SQL = `SELECT key, seq, superseded_seq, blob FROM kv_versions
  WHERE slot = ? AND superseded_seq IS NULL AND expires_at IS NOT NULL
    AND expires_at < ? AND written_at < ?
    AND NOT EXISTS (
      SELECT 1 FROM kv_absent_holds h
      WHERE h.key = kv_versions.key AND h.since < kv_versions.seq
        AND h.until > ?)
    AND NOT EXISTS (
      SELECT 1 FROM kv_versions older
      WHERE older.key = kv_versions.key AND older.seq < kv_versions.seq)
  LIMIT ?`;

/**
 * Schedules the R2 object of a large value for deletion, once no restore
 * can need it (see BLOB_GRACE_MS). Large-value references are unique to
 * one write, so nothing else refers to the object.
 */
export function trashBlob(sql: SqlStorage, blob: string, now: number): void {
  sql.exec(
    `INSERT INTO blob_trash (blob, delete_after) VALUES (?, ?)
     ON CONFLICT (blob) DO NOTHING`,
    blob,
    now + BLOB_GRACE_MS,
  );
}

/**
 * Puts R2 objects the orphan sweep found unused (orphan-sweep.ts) in the
 * trash, to be deleted after BLOB_GRACE_MS like the object of a collected
 * version. Each is checked here once more, in the caller's transaction:
 * one this shard uses, or already has in its trash, is left alone, so
 * sweeping an object twice changes nothing.
 * @returns the references put in the trash.
 */
export function trashOrphans(
  sql: SqlStorage,
  blobs: readonly string[],
  now: number,
): string[] {
  return blobs.filter((blob) => {
    if (blobIdInUse(sql, blob.slice(blob.indexOf(":") + 1))) {
      return false;
    }
    trashBlob(sql, blob, now);
    return true;
  });
}

/**
 * The owned slots with values past their time-to-live (and retention) that
 * no write has collected yet, for the shard's alarm to sweep.
 */
export function slotsWithExpiredKeys(
  sql: SqlStorage,
  now: number,
  limit: number,
): number[] {
  const cutoff = now - VERSION_RETENTION_MS;
  return sql
    .exec<{ slot: number }>(
      `SELECT DISTINCT v.slot FROM kv_versions AS v
       JOIN slots AS s ON s.slot = v.slot AND s.state = 'owned'
       WHERE v.expires_at IS NOT NULL AND v.superseded_seq IS NULL
         AND v.expires_at < ? AND v.written_at < ?
       LIMIT ?`,
      cutoff,
      cutoff,
      limit,
    )
    .toArray()
    .map((row) => row.slot);
}

/** When the next sweep of expired keys is due; null for none. */
export function nextExpirySweep(sql: SqlStorage): number | null {
  const first = sql
    .exec<{ expires_at: number; written_at: number }>(
      `SELECT v.expires_at, v.written_at FROM kv_versions AS v
       JOIN slots AS s ON s.slot = v.slot AND s.state = 'owned'
       WHERE v.expires_at IS NOT NULL AND v.superseded_seq IS NULL
       ORDER BY v.expires_at ASC LIMIT 1`,
    )
    .toArray()[0];
  if (!first) {
    return null;
  }
  let earliest = first.expires_at;
  if (first.expires_at < first.written_at) {
    // Legacy pre-clamp row: any row with a smaller effective expiry must also
    // have expires_at < first.written_at, so this stays within the index range.
    const row = sql
      .exec<{ at: number | null }>(
        `SELECT MIN(MAX(v.expires_at, v.written_at)) AS at FROM kv_versions AS v
         JOIN slots AS s ON s.slot = v.slot AND s.state = 'owned'
         WHERE v.expires_at IS NOT NULL AND v.superseded_seq IS NULL
           AND v.expires_at < ?`,
        first.written_at,
      )
      .one();
    earliest = row.at ?? first.written_at;
  }
  return earliest + VERSION_RETENTION_MS + 1;
}

/** When the next large value's R2 object may be deleted; null for none. */
export function nextBlobDelete(sql: SqlStorage): number | null {
  return sql
    .exec<{ at: number | null }>(
      "SELECT MIN(delete_after) AS at FROM blob_trash",
    )
    .one().at;
}

/**
 * Refuses to touch keys a prepared multi-slot transaction holds (see
 * kv/txn.ts): a key it will write may be neither read for a commit nor
 * written, and a key it read may not be written, until it is decided.
 * Locks of `ownTxn` (the transaction asking) do not count.
 * @throws DomainError `key_locked`.
 */
export function assertUnlocked(
  sql: SqlStorage,
  reads: readonly string[],
  writes: readonly string[],
  ownTxn: string | null,
): void {
  const check = (key: string, writing: boolean): void => {
    const lock = sql
      .exec<{ txn_id: string; mode: string }>(
        `SELECT txn_id, mode FROM kv_locks
         WHERE key = ? AND txn_id IS NOT ? AND (mode = 'write' OR ?)
         LIMIT 1`,
        key,
        ownTxn,
        writing ? 1 : 0,
      )
      .toArray()[0];
    if (lock !== undefined) {
      throw new DomainError(
        "key_locked",
        `key ${key} is held by a transaction being committed; retry shortly`,
      );
    }
  };
  for (const key of writes) {
    check(key, true);
  }
  for (const key of reads) {
    check(key, false);
  }
}

/**
 * Commits a transaction against one slot.
 *
 * MUST be called inside `transactionSync`: the validation, the sequence
 * bump, every write and the idempotency record commit together or not at
 * all.
 *
 * @param onMismatch the error for a failed read validation:
 *   `transaction_conflict` for transactions, `precondition_failed` for a
 *   conditional single-key write.
 * @param now the current time, for retention bookkeeping only.
 * @throws DomainError `invalid_request`, `payload_too_large`,
 *   `keys_not_colocated`, `idempotency_conflict`, the `onMismatch` code,
 *   and `stale_map` or `slot_migrating`.
 */
export function commitKeys(
  sql: SqlStorage,
  commit: KvCommit,
  onMismatch: ErrorCode,
  now: number,
): KvCommitOutcome {
  validateCommit(commit);
  const committed = keysOf(commit);
  const slot = commonSlot(committed);
  requireOwned(sql, slot, committed);

  const replay = findReplay(sql, slot, commit, now);
  if (replay !== null) {
    return replay;
  }
  // A multi-slot transaction prepared in this slot under the same key
  // records its commit under that key: a write here would take its place,
  // and the transaction would then skip this slot's writes.
  if (
    sql
      .exec(
        "SELECT 1 FROM kv_parts WHERE txn_id = ? AND slot = ? LIMIT 1",
        commit.idempotencyKey,
        slot,
      )
      .toArray().length > 0
  ) {
    throw new DomainError(
      "idempotency_conflict",
      `idempotency key ${commit.idempotencyKey} is in use by a transaction`,
    );
  }
  assertUnlocked(
    sql,
    commit.reads.map((read) => read.key),
    commit.writes.map((write) => write.key),
    null,
  );

  const meta = readSlotMeta(sql, slot);
  validateReads(sql, commit.reads, meta.seq, onMismatch, now);

  const single = commit.writes.length === 1 ? commit.writes[0] : undefined;
  // A single write's current version, read once: what it reports it
  // found, and what it supersedes.
  const before =
    single === undefined ? undefined : versionAt(sql, single.key, meta.seq);
  const existedBefore = before === undefined ? null : isLive(before, now);
  const seq = meta.seq + 1;
  writeSlotMeta(sql, slot, { ...meta, seq });
  for (const write of commit.writes) {
    writeVersion(sql, slot, write, seq, now, commit.by ?? null, before);
  }
  const retention = commit.idempotencyKey.startsWith(AUTO_KEY_PREFIX)
    ? AUTO_KEY_RETENTION_MS
    : CLIENT_KEY_RETENTION_MS;
  sql.exec(
    `INSERT INTO kv_commits
       (slot, idempotency_key, fingerprint, seq, expires_at, existed)
     VALUES (?, ?, ?, ?, ?, ?)`,
    slot,
    commit.idempotencyKey,
    commit.fingerprint,
    seq,
    now + retention,
    existedBefore === null ? null : existedBefore ? 1 : 0,
  );
  keepNote(sql, slot, commit, now + retention, now);
  collectGarbage(sql, slot, now);
  return { snapshot: seq, replayed: false, existedBefore };
}

/** One committed change of a key, as the change feed reports it. */
export interface KvChange {
  readonly key: string;
  /** The commit's sequence number in the slot: the key's new version. */
  readonly version: number;
  /**
   * The value written; null for a delete. For a large value (see `blob`)
   * the empty string, as in a read.
   */
  readonly value: string | null;
  /** When the value written expires, in milliseconds; absent for never. */
  readonly expiresAt?: number;
  /** A large value's reference in R2 (see large-values.ts). */
  readonly blob?: string;
  /**
   * The client that wrote it (attribution); null for a version written
   * before it was recorded, or by no client.
   */
  readonly by: string | null;
}

/** One page of the change feed of a prefix. */
export interface KvChangePage {
  /** The slot the prefix lives in. */
  readonly slot: number;
  /**
   * The slot sequence this page reaches: every change under the prefix at
   * or below it has been returned, on this page or before it. Asked for
   * again, it continues the feed.
   */
  readonly cursor: number;
  /** In commit order (sequence, then key); whole commits only. */
  readonly changes: readonly KvChange[];
  /** True when the page stopped early: ask again at once for the rest. */
  readonly more: boolean;
}

/** Most changes one page of the feed returns (a commit may overrun it). */
export const MAX_CHANGES_LIMIT = 1_000;
/**
 * Most bytes of keys and values one page of the feed carries, before the
 * commit that crosses it ends the page.
 */
export const CHANGES_PAGE_BYTES = SCAN_PAGE_BYTES;
/**
 * Most versions of the slot one page looks at, under the prefix or not: a
 * slot holds the keys of many prefixes, and a page that skipped a long
 * run of others' commits could otherwise keep the shard busy. At this
 * many the page ends (at a whole commit), even empty, with `more`.
 */
export const CHANGES_MAX_ROWS = SCAN_MAX_ROWS;

/**
 * Reads one page of the changes committed under `prefix` (which must hold
 * a whole hash tag, so its keys share one slot) after the slot sequence
 * `from`: every version of the slot's keys with a sequence above it, in
 * commit order, a commit's versions never split across pages. A version
 * is in `kv_versions` only once its commit is: a multi-slot
 * transaction's prepared writes wait in `kv_locks` and land here at the
 * slot's next sequence when that slot's part commits (kv/txn.ts).
 *
 * A cursor is a snapshot of the slot: the feed from `from` is complete
 * exactly when every version above `from` is still stored, which holds
 * for `from` at or above the slot's snapshot floor (collectGarbage raises
 * the floor to at least the sequence of every version it deletes). The
 * sequence and the floor move with the slot, so a cursor stays good
 * across a slot move; a promoted copy jumps both past the source's, so
 * every older cursor is refused there.
 *
 * @param request `from` null asks for the slot's current sequence: a
 *   cursor that starts the feed now, with no changes.
 * @throws DomainError `invalid_request` for a bad prefix or limit,
 *   `cursor_expired` when `from` is below the slot's snapshot floor or
 *   above its sequence, and `stale_map` or `slot_migrating`.
 */
export function readChanges(
  sql: SqlStorage,
  request: {
    readonly prefix: string;
    readonly from: number | null;
    readonly limit: number;
    /**
     * Only the changes this client wrote (attribution); absent or null
     * for every change. Pages and cursors move as without it: past every
     * commit looked at, whoever wrote it.
     */
    readonly by?: string | null;
  },
  maxRows: number = CHANGES_MAX_ROWS,
): KvChangePage {
  const slot = prefixSlot(request.prefix);
  if (
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > MAX_CHANGES_LIMIT
  ) {
    throw new DomainError(
      "invalid_request",
      `limit must be between 1 and ${MAX_CHANGES_LIMIT}`,
    );
  }
  requireOwned(sql, slot, [request.prefix]);
  const meta = readSlotMeta(sql, slot);
  const from = request.from;
  if (from === null) {
    return { slot, cursor: meta.seq, changes: [], more: false };
  }
  if (!Number.isSafeInteger(from) || from < 0) {
    throw new DomainError("invalid_request", "a cursor must be a sequence");
  }
  if (from < meta.snapshotFloor || from > meta.seq) {
    throw new DomainError(
      "cursor_expired",
      from > meta.seq
        ? "the cursor is ahead of this slot's history (it was restored); read the data again and start a new feed"
        : "changes after the cursor have been collected; read the data again and start a new feed",
    );
  }
  const changes: KvChange[] = [];
  let bytes = 0;
  let examined = 0;
  let more = false;
  // The last commit whose versions were all looked at.
  let done = from;
  let current: number | null = null;
  // No await while the cursor is open, so stopping early is safe.
  const rows = sql.exec<{ key: string; seq: number }>(
    `SELECT key, seq FROM kv_versions
     WHERE slot = ? AND seq > ?
     ORDER BY seq, key`,
    slot,
    from,
  );
  for (const row of rows) {
    if (row.seq !== current) {
      if (current !== null) {
        done = current;
      }
      if (
        changes.length >= request.limit ||
        bytes >= CHANGES_PAGE_BYTES ||
        examined >= maxRows
      ) {
        more = true;
        break;
      }
      current = row.seq;
    }
    examined += 1;
    if (!row.key.startsWith(request.prefix)) {
      continue;
    }
    const version = sql
      .exec<VersionRow & { written_by: string | null }>(
        "SELECT seq, value, expires_at, blob, written_by FROM kv_versions WHERE key = ? AND seq = ?",
        row.key,
        row.seq,
      )
      .one();
    const by = request.by ?? null;
    if (by !== null && version.written_by !== by) {
      continue;
    }
    changes.push({
      key: row.key,
      version: row.seq,
      value: version.value,
      ...(version.expires_at === null ? {} : { expiresAt: version.expires_at }),
      ...(version.blob === null ? {} : { blob: version.blob }),
      by: version.written_by,
    });
    bytes += row.key.length + (version.value?.length ?? 0);
  }
  // Every version above `from` was looked at: the page reaches the slot's
  // sequence, past commits that left no version under the prefix (another
  // prefix's, a delete of an absent key).
  return { slot, cursor: more ? done : meta.seq, changes, more };
}
