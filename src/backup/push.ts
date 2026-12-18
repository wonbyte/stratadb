/**
 * The opt-in push of committed key-value changes to a Cloudflare Queue.
 *
 * Off by default
 *  It runs only when the Worker has a queue producer binding named
 *  `CHANGES_QUEUE` (cloudflare.config.ts has a commented example) and an
 *  operator has enabled a prefix (`PUT /admin/push/<prefix>`, feeds.ts).
 *  Without both nothing here runs, nothing is kept, and it costs nothing.
 *
 * Where messages come from
 *  The change log (changelog.ts), as for the export (export.ts), with a
 *  cursor of its own, `pushed_lsn`: the shard's alarm reads the records
 *  above it in bounded batches, turns the new versions of keys under an
 *  enabled prefix into messages ({@link PushChange}), sends them with
 *  `sendBatch`, and only after a send has succeeded moves the cursor past
 *  what it carried, in a synchronous step of its own. While the push is
 *  on, the log keeps every record above `pushed_lsn` (changelog.ts
 *  `truncateLog`). A write never waits for it.
 *
 * Delivery and order
 *  At least once: a send that succeeded but whose cursor update was lost
 *  is sent again. Each message carries the key's `slot` and `seq` (the
 *  version: a slot's commit sequence, which only grows and moves with the
 *  slot), so a consumer drops a repeat, and an older version arriving
 *  after a newer one, by keeping per key the highest `seq` it applied.
 *  The shard sends in commit order, but a queue may deliver out of order
 *  (retries, concurrent consumers); `seq` is what orders. docs/push/
 *  message-schema.json is the schema; specs/push.spock checks that this
 *  gives every consumer the data's latest versions, exactly once in effect.
 *
 * Exactly what the shard committed
 *  As in the export: a version is pushed once, by the shard that committed
 *  it. The rows a slot move imports are passed over (the source pushed
 *  them, from its own log, which it keeps until the push has them); a
 *  version being superseded (logged again) is not a new version; physical
 *  removals (garbage collection, a released slot's purge) are not changes.
 *  A delete is a version without a value, pushed as `op: "del"`. Changes
 *  applied by a transaction, a change set, an undo or an operator's
 *  restore of keys are commits like any other.
 *
 * Never silent
 *  A queue that refuses sends keeps the records in the log, up to
 *  PUSH_BACKLOG_MAX_RECORDS records or PUSH_BACKLOG_MAX_BYTES bytes; past
 *  that the push skips ahead and sends a `gap` message naming the slots
 *  whose changes it dropped, so that the consumer reads them again (GET
 *  /kv). A gap in the log itself (records removed by code that did not
 *  keep them for the push: a rollback) is reported the same way. A
 *  promotion, which discards history the queue may have carried, sends a
 *  `superseded` message (see {@link PushMarker}).
 *
 * There must never be an `await` in this module but the one on the send.
 */

import { currentLsn, readLogAfter, type ChangeRecord } from "./changelog";
import { toExportRecord } from "./export";
import { coveringPrefix, type PushPrefix } from "./feeds";
import { blobSize } from "../kv/large-values";
import { utf8ByteLength } from "../core/validation";

/** What the push needs of a queue producer binding. */
export interface PushSink {
  sendBatch(messages: Iterable<{ body: PushMessage }>): Promise<unknown>;
}

/** The message schema version; bumped on any breaking change. */
export const PUSH_SCHEMA_VERSION = 1;

/** Fields every message has. */
type PushBase = {
  /** {@link PUSH_SCHEMA_VERSION}. */
  readonly v: number;
  /** The shard that sent it. */
  readonly shard: string;
  /** Its log sequence number there; `(shard, lsn, type)` names a message. */
  readonly lsn: number;
  /** When the shard logged it, in ms since the epoch. Orders nothing. */
  readonly at: number;
};

/**
 * A new version of a key. `value` is present when the prefix pushes
 * values and the value is at most PUSH_VALUE_MAX_BYTES; a larger one has
 * `large: true` and its `size` instead (read it with GET /kv/<key>).
 */
export type PushChange = PushBase & {
  readonly type: "change";
  readonly op: "put" | "del";
  readonly key: string;
  readonly slot: number;
  readonly seq: number;
  readonly value?: string;
  readonly large?: true;
  readonly size?: number;
  readonly expiresAt: number | null;
  readonly writtenAt: number;
  /** The client that wrote it (attribution); null when not recorded. */
  readonly by: string | null;
};

/**
 * Changes this shard committed but did not push: `slots` lists the slots
 * they were in (null: unknown, any). A consumer reads those slots' keys
 * again.
 */
export type PushGap = PushBase & {
  readonly type: "gap";
  readonly fromLsn: number;
  readonly toLsn: number;
  readonly slots: readonly number[] | null;
};

/**
 * A promotion replaced this shard's history of `slot` after `restoredLsn`
 * with that of `copy`, restored from it: the versions of the slot this
 * shard pushed after that point are undone. Every version it issued in
 * the slot is at most `maxSeq`, and every version the copy commits is
 * above it (THREAT-MODEL.md I20). A consumer ignores from then on any
 * change of the slot with `seq <= maxSeq` (a late or repeated delivery of
 * an undone version), and replaces what it holds for the slot's keys with
 * what it reads now.
 */
export type PushSuperseded = PushBase & {
  readonly type: "superseded";
  readonly promotion: string;
  readonly copy: string;
  readonly restoredLsn: number;
  readonly slot: number;
  readonly maxSeq: number;
};

/** One message of the changes queue. */
export type PushMessage = PushChange | PushGap | PushSuperseded;

/** The largest value a message carries; larger ones are a reference. */
export const PUSH_VALUE_MAX_BYTES = 32 * 1024;
/** Messages per `sendBatch` (the platform's limit is 100). */
export const PUSH_BATCH_MESSAGES = 100;
/** Bytes per `sendBatch`, well under the platform's 256 KB. */
export const PUSH_BATCH_BYTES = 200_000;
/** Change records one step reads. */
export const PUSH_LOG_RECORDS = 500;
const PUSH_LOG_BYTES = 1024 * 1024;
/** Change records one alarm run pushes at most before coming back. */
export const PUSH_RECORDS_PER_ALARM = 16_000;
/** Records kept for a queue that refuses sends, before a gap. */
export const PUSH_BACKLOG_MAX_RECORDS = 200_000;
export const PUSH_BACKLOG_MAX_BYTES = 256 * 1024 * 1024;

/**
 * The push's tables. Not logged: they describe the queue, not the data.
 * Expand-only: code from before them ignores them; its truncation of the
 * log ignores `pushed_lsn`, and the push, back on this code, finds the
 * gap and sends a `gap` message (see {@link pushBatch}).
 */
export const PUSH_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE push_state (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     active INTEGER NOT NULL,
     pushed_lsn INTEGER NOT NULL
   )`,
  "INSERT INTO push_state (id, active, pushed_lsn) VALUES (1, 0, 0)",
  `CREATE TABLE push_imports (
     from_lsn INTEGER PRIMARY KEY,
     to_lsn INTEGER NOT NULL
   )`,
  `CREATE TABLE push_markers (
     id INTEGER PRIMARY KEY,
     lsn INTEGER NOT NULL,
     at INTEGER NOT NULL,
     record TEXT NOT NULL
   )`,
];

export interface PushState {
  readonly active: boolean;
  readonly pushedLsn: number;
}

export function readPushState(sql: SqlStorage): PushState {
  const row = sql
    .exec<{
      active: number;
      pushed_lsn: number;
    }>("SELECT active, pushed_lsn FROM push_state")
    .one();
  return { active: row.active === 1, pushedLsn: row.pushed_lsn };
}

/**
 * Turns the push on, starting after `fromLsn` (what was committed up to
 * it is not pushed), or off (forgetting what was kept for it). An
 * operator enabling a prefix starts it at the current LSN; a queue binding
 * that appears with a deploy, at the oldest record R2 does not have yet,
 * as the export does. Synchronous; the caller truncates the log after
 * turning it off.
 */
export function setPushActive(
  sql: SqlStorage,
  active: boolean,
  fromLsn = 0,
): void {
  if (active) {
    sql.exec(
      "UPDATE push_state SET active = 1, pushed_lsn = MAX(pushed_lsn, ?) WHERE active = 0",
      fromLsn,
    );
  } else {
    sql.exec("UPDATE push_state SET active = 0 WHERE active = 1");
    sql.exec("DELETE FROM push_imports");
    sql.exec("DELETE FROM push_markers");
  }
}

/**
 * A promoted copy, in its promotion's transaction: its history starts
 * now (the log before it was dropped). Synchronous.
 */
export function startPromotedPush(sql: SqlStorage): void {
  sql.exec(
    "UPDATE push_state SET pushed_lsn = MAX(pushed_lsn, ?)",
    currentLsn(sql),
  );
  sql.exec("DELETE FROM push_imports");
}

/**
 * Records that the records after `before`, up to now, are a slot move's
 * import, which the push passes over. In the import's own transaction, at
 * its end. Nothing while the push is off.
 */
export function recordPushImport(sql: SqlStorage, before: number): void {
  const after = currentLsn(sql);
  if (after <= before || !readPushState(sql).active) {
    return;
  }
  const extended = sql
    .exec(
      "UPDATE push_imports SET to_lsn = ? WHERE to_lsn = ? RETURNING from_lsn",
      after,
      before,
    )
    .toArray();
  if (extended.length === 0) {
    sql.exec(
      "INSERT INTO push_imports (from_lsn, to_lsn) VALUES (?, ?)",
      before + 1,
      after,
    );
  }
}

/** What a marker says (see {@link recordPushMarker}). */
export type PushMarker =
  | Pick<PushGap, "type" | "fromLsn" | "toLsn" | "slots">
  | Pick<
      PushSuperseded,
      "type" | "promotion" | "copy" | "restoredLsn" | "slot" | "maxSeq"
    >;

/**
 * Records a marker at the current LSN, sent with the records up to it.
 * Nothing while the push is off. Synchronous.
 */
export function recordPushMarker(
  sql: SqlStorage,
  marker: PushMarker,
  now: number,
): void {
  if (!readPushState(sql).active) {
    return;
  }
  sql.exec(
    "INSERT INTO push_markers (lsn, at, record) VALUES (?, ?, ?)",
    currentLsn(sql),
    now,
    JSON.stringify(marker),
  );
}

function parsePushMarker(text: string): PushMarker | null {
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
  const type = field("type");
  if (type === "gap") {
    const fromLsn = field("fromLsn");
    const toLsn = field("toLsn");
    const slots = field("slots");
    if (
      typeof fromLsn === "number" &&
      typeof toLsn === "number" &&
      (slots === null ||
        (Array.isArray(slots) &&
          slots.every((slot) => typeof slot === "number")))
    ) {
      return { type, fromLsn, toLsn, slots };
    }
    return null;
  }
  if (type === "superseded") {
    const promotion = field("promotion");
    const copy = field("copy");
    const restoredLsn = field("restoredLsn");
    const slot = field("slot");
    const maxSeq = field("maxSeq");
    if (
      typeof promotion === "string" &&
      typeof copy === "string" &&
      typeof restoredLsn === "number" &&
      typeof slot === "number" &&
      typeof maxSeq === "number"
    ) {
      return { type, promotion, copy, restoredLsn, slot, maxSeq };
    }
  }
  return null;
}

/**
 * Turns one change record into a message, or null when it is not pushed
 * (not a new key-value version, or not under an enabled prefix).
 */
export function toPushMessage(
  shard: string,
  record: ChangeRecord,
  prefixes: readonly PushPrefix[],
): PushChange | null {
  const exported = toExportRecord(shard, record);
  if (exported === null || exported.tbl !== "kv_versions") {
    return null;
  }
  const settings = coveringPrefix(prefixes, exported.key);
  if (settings === null) {
    return null;
  }
  const blobRef = record.row[8];
  const base = {
    v: PUSH_SCHEMA_VERSION,
    type: "change" as const,
    shard,
    lsn: record.lsn,
    at: record.at,
    op: exported.op,
    key: exported.key,
    slot: exported.slot,
    seq: exported.seq,
    expiresAt: exported.expires_at,
    writtenAt: exported.written_at,
    by: exported.written_by,
  };
  if (!settings.values || exported.op === "del") {
    return base;
  }
  if (exported.blob) {
    return {
      ...base,
      large: true,
      size: typeof blobRef === "string" ? blobSize(blobRef) : 0,
    };
  }
  const value = exported.value ?? "";
  const size = utf8ByteLength(value);
  return size <= PUSH_VALUE_MAX_BYTES
    ? { ...base, value }
    : { ...base, large: true, size };
}

/** Records above the cursor, less imports: what a refusing queue costs. */
export function pushBacklog(sql: SqlStorage): {
  records: number;
  bytes: number;
} {
  const { pushedLsn } = readPushState(sql);
  const row = sql
    .exec<{ n: number; bytes: number | null }>(
      `SELECT COUNT(*) AS n, SUM(length(row)) AS bytes FROM changelog AS c
       WHERE c.lsn > ?
         AND NOT EXISTS (SELECT 1 FROM push_imports AS i
                         WHERE c.lsn BETWEEN i.from_lsn AND i.to_lsn)`,
      pushedLsn,
    )
    .one();
  return { records: row.n, bytes: row.bytes ?? 0 };
}

/**
 * Gives up a backlog past the bounds (only for a queue that refuses
 * sends: the caller decides): moves the cursor to the current LSN and
 * records a `gap` marker naming the slots of the key-value changes
 * dropped. Synchronous; the caller truncates the log.
 * @returns the range skipped, or null when within bounds.
 */
export function capPushBacklog(
  sql: SqlStorage,
  now: number,
  limits: { readonly records: number; readonly bytes: number } = {
    records: PUSH_BACKLOG_MAX_RECORDS,
    bytes: PUSH_BACKLOG_MAX_BYTES,
  },
): { fromLsn: number; toLsn: number; slots: number[] } | null {
  const state = readPushState(sql);
  if (!state.active) {
    return null;
  }
  const backlog = pushBacklog(sql);
  if (backlog.records <= limits.records && backlog.bytes <= limits.bytes) {
    return null;
  }
  const to = currentLsn(sql);
  const slots = sql
    .exec<{ slot: number | null }>(
      `SELECT DISTINCT json_extract(row, '$[2]') AS slot FROM changelog
       WHERE tbl = 'kv_versions' AND op = 'put' AND lsn > ? AND lsn <= ?`,
      state.pushedLsn,
      to,
    )
    .toArray()
    .flatMap((row) => (typeof row.slot === "number" ? [row.slot] : []))
    .sort((a, b) => a - b);
  advancePush(sql, to);
  const gap = { fromLsn: state.pushedLsn + 1, toLsn: to, slots };
  recordPushMarker(sql, { type: "gap", ...gap }, now);
  return gap;
}

function advancePush(sql: SqlStorage, lsn: number): void {
  sql.exec("UPDATE push_state SET pushed_lsn = MAX(pushed_lsn, ?)", lsn);
  sql.exec(
    `DELETE FROM push_imports
     WHERE to_lsn <= (SELECT pushed_lsn FROM push_state)`,
  );
}

function forgetPushMarkers(sql: SqlStorage, ids: readonly number[]): void {
  for (const id of ids) {
    sql.exec("DELETE FROM push_markers WHERE id = ?", id);
  }
}

/** Whether there is anything above the cursor, or a marker to send. */
export function hasPushPending(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        `SELECT 1 FROM changelog
         WHERE lsn > (SELECT pushed_lsn FROM push_state) LIMIT 1`,
      )
      .toArray().length > 0 ||
    sql.exec("SELECT 1 FROM push_markers LIMIT 1").toArray().length > 0
  );
}

/** What one step did. */
export interface PushReport {
  /** Change records the cursor moved past. */
  readonly records: number;
  /** Messages sent. */
  readonly sent: number;
  /** A range missing from the log ahead of the cursor, reported as a gap. */
  readonly gap: { fromLsn: number; toLsn: number } | null;
}

/** Splits messages into sends within the platform's limits. */
export function chunkMessages(
  messages: readonly {
    lsn: number;
    body: PushMessage;
    markerId?: number;
  }[],
): { upTo: number; bodies: PushMessage[]; markerIds: number[] }[] {
  const chunks: { upTo: number; bodies: PushMessage[]; markerIds: number[] }[] =
    [];
  let current: {
    upTo: number;
    bodies: PushMessage[];
    markerIds: number[];
  } | null = null;
  let bytes = 0;
  for (const message of messages) {
    const size = utf8ByteLength(JSON.stringify(message.body)) + 200;
    if (
      current === null ||
      current.bodies.length >= PUSH_BATCH_MESSAGES ||
      bytes + size > PUSH_BATCH_BYTES
    ) {
      current = { upTo: message.lsn, bodies: [], markerIds: [] };
      chunks.push(current);
      bytes = 0;
    }
    current.bodies.push(message.body);
    if (message.markerId !== undefined) {
      current.markerIds.push(message.markerId);
    }
    current.upTo = message.lsn;
    bytes += size;
  }
  return chunks;
}

/**
 * Reads the next batch above the cursor, sends its messages (markers in
 * LSN order among them) in sends within the platform's limits, and after
 * each send moves the cursor past what it carried. `commit` runs a
 * synchronous step in one transaction.
 * @throws whatever a send throws; the cursor is then past the sends that
 *   succeeded only.
 */
export async function pushBatch(
  sql: SqlStorage,
  sink: PushSink,
  shard: string,
  prefixes: readonly PushPrefix[],
  now: number,
  commit: (step: () => void) => void,
): Promise<PushReport> {
  const { pushedLsn } = readPushState(sql);
  const batch = readLogAfter(sql, pushedLsn, PUSH_LOG_RECORDS, PUSH_LOG_BYTES);
  const first = batch[0];
  const last = batch.at(-1);
  let gap: { fromLsn: number; toLsn: number } | null = null;
  // Records missing ahead of the cursor: before the first one read, or
  // all of them when none is left though the log went on.
  const missingTo = first === undefined ? currentLsn(sql) : first.lsn - 1;
  if (missingTo > pushedLsn) {
    const missing = { fromLsn: pushedLsn + 1, toLsn: missingTo };
    gap = missing;
    commit(() => {
      recordPushMarker(sql, { type: "gap", ...missing, slots: null }, now);
      // The marker sits at the current LSN; it must go before the records
      // after the gap, so it takes the gap's last LSN.
      sql.exec(
        "UPDATE push_markers SET lsn = ? WHERE id = (SELECT MAX(id) FROM push_markers)",
        missing.toLsn,
      );
      advancePush(sql, missing.toLsn);
    });
  }
  const upTo = last?.lsn ?? pushedLsn;
  const imports = sql
    .exec<{ from_lsn: number; to_lsn: number }>(
      "SELECT from_lsn, to_lsn FROM push_imports WHERE to_lsn > ? AND from_lsn <= ?",
      pushedLsn,
      upTo,
    )
    .toArray();
  const messages: { lsn: number; body: PushMessage; markerId?: number }[] = [];
  for (const record of batch) {
    if (
      imports.some(
        (range) => range.from_lsn <= record.lsn && record.lsn <= range.to_lsn,
      )
    ) {
      continue;
    }
    const message = toPushMessage(shard, record, prefixes);
    if (message !== null) {
      messages.push({ lsn: record.lsn, body: message });
    }
  }
  const markerRows = sql
    .exec<{ id: number; lsn: number; at: number; record: string }>(
      "SELECT id, lsn, at, record FROM push_markers WHERE lsn <= ? ORDER BY lsn, id",
      upTo,
    )
    .toArray();
  const markers = markerRows.flatMap((row) => {
    const marker = parsePushMarker(row.record);
    return marker === null
      ? []
      : [
          {
            lsn: row.lsn,
            markerId: row.id,
            body: {
              v: PUSH_SCHEMA_VERSION,
              shard,
              lsn: row.lsn,
              at: row.at,
              ...marker,
            } satisfies PushMessage,
          },
        ];
  });
  // Markers before the records after them (a marker at LSN n follows the
  // record n).
  const ordered = [...messages, ...markers].sort((a, b) => a.lsn - b.lsn);
  let sent = 0;
  for (const chunk of chunkMessages(ordered)) {
    // semguard: -typescript/no-await-in-loop -- sends go in order: each moves the cursor the next one starts from
    await sink.sendBatch(chunk.bodies.map((body) => ({ body })));
    sent += chunk.bodies.length;
    commit(() => {
      advancePush(sql, chunk.upTo);
      forgetPushMarkers(sql, chunk.markerIds);
    });
  }
  // Every marker read was sent above; one that could not be read goes too.
  commit(() => {
    advancePush(sql, upTo);
    forgetPushMarkers(
      sql,
      markerRows.map((row) => row.id),
    );
  });
  return { records: upTo - pushedLsn, sent, gap };
}
