/**
 * The search index of one shard: full text in SQLite FTS5, here, and the
 * bookkeeping of vectors in Vectorize (the calls themselves are the
 * shard's, src/shard/feed-rpcs.ts).
 *
 * Off by default
 *  Nothing here runs, and nothing is kept, until an operator indexes a
 *  prefix (`PUT /admin/search/<prefix>`, feeds.ts). The text index needs
 *  no binding: it is SQLite inside the shard, so it costs only the rows it
 *  writes. Vectors need the `AI` and `SEARCH_VECTORS` bindings, which
 *  cloudflare.config.ts declares only commented out.
 *
 * Derived from the data, never from the write
 *  A write does no indexing work: the index follows the change log
 *  (changelog.ts) from the shard's alarm, as the export does, with a cursor
 *  of its own (`indexed_lsn`). For each key a batch of the log touched,
 *  the index entry is derived again from the key's current version
 *  ({@link refreshKey}): a new version replaces the entry, a delete, an
 *  expiry collected, a slot released or purged removes it. So the log
 *  only says *which* keys to look at, and anything that lost track (a gap
 *  in the log, a promotion, a prefix newly enabled or changed) is put right
 *  by deriving the entries of a whole prefix again from the data
 *  (`backfill_after`, {@link backfillStep}). The index lags the data by
 *  the alarm's delay (about a second) and, after such a rebuild, by the
 *  rebuild; every hit is checked against the data when it is read.
 *
 * Slot moves
 *  The rows a slot move imports are logged on the target like any other
 *  change, so the target indexes them as they arrive (a slot still
 *  importing is indexed but not searched); the source's purge of the slot
 *  removes its entries. A search reads only slots the shard owns, so a key
 *  is found on one shard at a time.
 *
 * Vectors
 *  Each shard keeps its own vectors: a vector's id is made of the shard's
 *  name and the key (feed-bindings.ts `vectorId`), so a shard may always
 *  delete what it made, whoever owns the slot now. A slot move's target
 *  and a promoted copy embed the slot's keys again under their own ids;
 *  the source's purge removes its entries, which queues the deletes of its
 *  vectors. A search checks every vector hit with the slot's owner, so a
 *  key found twice meanwhile is answered once. Removing a prefix queues
 *  the deletes of its vectors, and the index stays on until they are done.
 *
 * Ranking (THREAT-MODEL.md, I55)
 *  FTS5's bm25 weighs a word by how rare it is in the whole table, so its
 *  scores would change with keys outside the caller's scope. A hit is
 *  scored instead from its own text alone ({@link scoreText}): how many of
 *  the query's words it has, then how dense they are in it.
 *
 * There must never be an `await` in this module.
 */

import { currentLsn, readLogAfter } from "./changelog";
import {
  coveringPrefix,
  prefixesOverlap,
  type FieldSpec,
  type SearchPrefix,
} from "./feeds";
import { compareKeys, latestItem, prefixUpperBound } from "../kv/kv";
import {
  findSlot,
  requireOwned,
  requireServes,
  servedSlotRecords,
  type SlotRestriction,
} from "../slots/ownership";
import { hash32, slotOf } from "../slots/partition";

/**
 * The search index's tables. Not logged: the index is derived from the
 * data, and rebuilt from it after a restore (see the module comment).
 *
 * Expand-only. Code from before them ignores them; its truncation of the
 * log ignores `indexed_lsn`, and the index, back on this code, finds the
 * gap and rebuilds (see {@link indexLog}).
 */
export const SEARCH_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE search_state (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     active INTEGER NOT NULL,
     indexed_lsn INTEGER NOT NULL,
     vectors INTEGER NOT NULL
   )`,
  "INSERT INTO search_state (id, active, indexed_lsn, vectors) VALUES (1, 0, 0, 0)",
  // One row per indexed prefix. `backfill_after`: null when its entries
  // are current; otherwise the key after which deriving them again goes
  // on ("" from the start). `removing`: 1 once the operator dropped it,
  // until its entries are gone.
  `CREATE TABLE search_prefixes (
     prefix TEXT PRIMARY KEY,
     text TEXT,
     embed TEXT,
     backfill_after TEXT,
     removing INTEGER NOT NULL DEFAULT 0
   )`,
  // One row per indexed key: its id is the rowid of its full-text row.
  // `embed_hash`: what its vector should be made of; `vector_hash`: what
  // the vector index has (null: no vector).
  `CREATE TABLE search_docs (
     id INTEGER PRIMARY KEY,
     key TEXT NOT NULL UNIQUE,
     prefix TEXT NOT NULL,
     slot INTEGER NOT NULL,
     seq INTEGER NOT NULL,
     embed_hash TEXT,
     vector_hash TEXT
   )`,
  "CREATE INDEX search_docs_by_prefix ON search_docs (prefix)",
  "CREATE INDEX search_docs_with_vectors ON search_docs (id) WHERE vector_hash IS NOT NULL",
  // Contentless: only the index is stored, not the text a second time (a
  // snippet is made from the value when it is read).
  "CREATE VIRTUAL TABLE search_fts USING fts5(body, content = '', contentless_delete = 1, tokenize = 'porter unicode61')",
  // Keys whose vector is to be made, replaced or deleted. `gen` rises each
  // time a key is queued again, so a run finishing old work keeps it.
  `CREATE TABLE search_vector_queue (
     key TEXT PRIMARY KEY,
     gen INTEGER NOT NULL
   )`,
];

/** Change records one indexing step reads. */
export const SEARCH_LOG_BATCH_RECORDS = 1_000;
const SEARCH_LOG_BATCH_BYTES = 4 * 1024 * 1024;
/** Keys one backfill or removal step derives again. */
export const SEARCH_BACKFILL_KEYS = 200;
/** The longest text embedded, in characters (the model reads ~512 tokens). */
export const EMBED_MAX_CHARS = 2_000;
/** The longest snippet of a semantic hit, in characters. */
const PREVIEW_CHARS = 160;
/** Most terms of a text query. */
export const MAX_QUERY_TERMS = 16;
/**
 * Most matching keys of one prefix a shard ranks for one query, the first
 * in key order (ranking reads each one's value).
 */
export const SEARCH_TEXT_CANDIDATES = 500;
/** Words of a snippet. */
const SNIPPET_WORDS = 16;
/**
 * Change records the index may trail the log by before it gives up
 * following it and derives itself again from the data: past this, it
 * would keep the log from being trimmed.
 */
export const SEARCH_MAX_LAG_RECORDS = 200_000;
/** The most records of a search's own lag counted (`lagRecords`). */
export const SEARCH_LAG_COUNT_MAX = 10_000;
/**
 * The most unread change records one search reads, on each shard, to
 * count its own lag: one pass, whatever the number of its prefixes.
 */
export const SEARCH_LAG_SCAN_RECORDS = 20_000;

/** Slot states whose data a shard holds: indexed. */
const HELD_STATES: ReadonlySet<string> = new Set([
  "owned",
  "exporting",
  "importing",
]);
/** Slot states a shard answers reads for: searched. */
const SERVED_STATES: ReadonlySet<string> = new Set(["owned", "exporting"]);

/** Where the index stands. */
export interface SearchState {
  readonly active: boolean;
  readonly indexedLsn: number;
  readonly vectors: boolean;
}

export function readSearchState(sql: SqlStorage): SearchState {
  const row = sql
    .exec<{
      active: number;
      indexed_lsn: number;
      vectors: number;
    }>("SELECT active, indexed_lsn, vectors FROM search_state")
    .one();
  return {
    active: row.active === 1,
    indexedLsn: row.indexed_lsn,
    vectors: row.vectors === 1,
  };
}

type PrefixRow = {
  prefix: string;
  text: string | null;
  embed: string | null;
  backfill_after: string | null;
  removing: number;
};

function specOf(text: string | null): FieldSpec | null {
  if (text === null) {
    return null;
  }
  const parsed: unknown = JSON.parse(text);
  if (parsed === "value") {
    return "value";
  }
  return Array.isArray(parsed)
    ? parsed.filter((path): path is string => typeof path === "string")
    : null;
}

/** The prefixes indexed now (not being removed). */
export function indexedPrefixes(sql: SqlStorage): SearchPrefix[] {
  return sql
    .exec<PrefixRow>(
      "SELECT prefix, text, embed, backfill_after, removing FROM search_prefixes WHERE removing = 0",
    )
    .toArray()
    .map((row) => ({
      prefix: row.prefix,
      text: specOf(row.text),
      embed: specOf(row.embed),
    }));
}

/**
 * Takes the operator's search prefixes (feeds.ts) as this shard's: a new
 * or changed prefix is derived again from the data, a dropped one has its
 * entries removed. Turning the index on starts its cursor at the current
 * LSN: what is older is reached by the backfill. Synchronous.
 */
export function applySearchPrefixes(
  sql: SqlStorage,
  wanted: readonly SearchPrefix[],
): void {
  const current = new Map(
    sql
      .exec<PrefixRow>(
        "SELECT prefix, text, embed, backfill_after, removing FROM search_prefixes",
      )
      .toArray()
      .map((row) => [row.prefix, row]),
  );
  for (const entry of wanted) {
    const text = entry.text === null ? null : JSON.stringify(entry.text);
    const embed = entry.embed === null ? null : JSON.stringify(entry.embed);
    const row = current.get(entry.prefix);
    if (
      row !== undefined &&
      row.removing === 0 &&
      row.text === text &&
      row.embed === embed
    ) {
      continue;
    }
    sql.exec(
      `INSERT INTO search_prefixes (prefix, text, embed, backfill_after, removing)
       VALUES (?, ?, ?, '', 0)
       ON CONFLICT (prefix) DO UPDATE SET text = excluded.text,
         embed = excluded.embed, backfill_after = '', removing = 0`,
      entry.prefix,
      text,
      embed,
    );
  }
  const kept = new Set(wanted.map((entry) => entry.prefix));
  for (const prefix of current.keys()) {
    if (!kept.has(prefix)) {
      sql.exec(
        "UPDATE search_prefixes SET removing = 1, backfill_after = NULL WHERE prefix = ?",
        prefix,
      );
    }
  }
  syncSearchActive(sql);
}

/**
 * On while any prefix row is left (removals included), or vector deletes
 * wait: a removed prefix's vectors go before the index turns off.
 * Synchronous.
 */
export function syncSearchActive(sql: SqlStorage): void {
  const any =
    sql.exec("SELECT 1 FROM search_prefixes LIMIT 1").toArray().length > 0 ||
    sql.exec("SELECT 1 FROM search_vector_queue LIMIT 1").toArray().length > 0;
  const { active } = readSearchState(sql);
  if (any && !active) {
    sql.exec(
      "UPDATE search_state SET active = 1, indexed_lsn = MAX(indexed_lsn, ?)",
      currentLsn(sql),
    );
  } else if (!any && active) {
    sql.exec("UPDATE search_state SET active = 0");
  }
}

/**
 * Whether this shard has vector work or vectors of its own: queued keys,
 * or entries whose vector the index holds. Vectors stay on while it has,
 * so that what it made is deleted when its prefix goes.
 */
export function hasVectors(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT 1 FROM search_vector_queue LIMIT 1").toArray().length >
      0 ||
    sql
      .exec("SELECT 1 FROM search_docs WHERE vector_hash IS NOT NULL LIMIT 1")
      .toArray().length > 0
  );
}

/**
 * Gives up following the log when the index trails it by more than
 * `maxLag` records (it would keep the log from being trimmed): moves the
 * cursor to the head and derives every prefix again from the data, as
 * after a gap. Synchronous; the caller truncates the log.
 * @returns whether it did.
 */
export function capSearchLag(
  sql: SqlStorage,
  maxLag: number = SEARCH_MAX_LAG_RECORDS,
): boolean {
  const state = readSearchState(sql);
  if (!state.active || currentLsn(sql) - state.indexedLsn <= maxLag) {
    return false;
  }
  rebuildSearchIndex(sql);
  return true;
}

/**
 * Derives every prefix's entries again from the data (after a gap in the
 * log, a promotion, or vectors turned on). Synchronous.
 */
export function rebuildSearchIndex(sql: SqlStorage): void {
  sql.exec("UPDATE search_prefixes SET backfill_after = '' WHERE removing = 0");
  if (readSearchState(sql).active) {
    sql.exec("UPDATE search_state SET indexed_lsn = ?", currentLsn(sql));
  }
}

/**
 * Turns vector upkeep on or off: on while the bindings are there and
 * allowed and a prefix is embedded or this shard still has vectors (see
 * {@link hasVectors}). Turned on, every embedded prefix is derived again
 * so that the vectors of keys written meanwhile are made; turned off, the
 * queue is dropped (it is empty unless the bindings went away, and then
 * nothing can be done with it). Synchronous.
 */
export function setVectorsOn(sql: SqlStorage, on: boolean): void {
  const { vectors } = readSearchState(sql);
  if (on && !vectors) {
    sql.exec("UPDATE search_state SET vectors = 1");
    sql.exec(
      "UPDATE search_prefixes SET backfill_after = '' WHERE removing = 0 AND embed IS NOT NULL",
    );
  } else if (!on && vectors) {
    sql.exec("UPDATE search_state SET vectors = 0");
    sql.exec("DELETE FROM search_vector_queue");
  }
}

/**
 * The text of `value` that `spec` names: for `"value"`, every string and
 * number of a JSON value (or the text itself, when it is not JSON); for a
 * list of paths, those fields' strings and numbers. Empty when nothing
 * matches.
 */
export function extractText(value: string, spec: FieldSpec): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return spec === "value" ? value : "";
  }
  const out: string[] = [];
  const collect = (node: unknown, depth: number): void => {
    if (depth > 32) {
      return;
    }
    if (typeof node === "string") {
      out.push(node);
    } else if (typeof node === "number") {
      out.push(String(node));
    } else if (Array.isArray(node)) {
      node.forEach((item) => collect(item, depth + 1));
    } else if (typeof node === "object" && node !== null) {
      Object.values(node).forEach((item) => collect(item, depth + 1));
    }
  };
  if (spec === "value") {
    collect(parsed, 0);
  } else {
    for (const path of spec) {
      let node: unknown = parsed;
      for (const segment of path.split(".")) {
        node =
          typeof node === "object" && node !== null && !Array.isArray(node)
            ? Object.getOwnPropertyDescriptor(node, segment)?.value
            : undefined;
      }
      collect(node, 0);
    }
  }
  return out.join("\n");
}

/** A change detector for embedded text (not a cryptographic hash). */
export function textHash(text: string): string {
  return `${text.length.toString(36)}.${hash32(text).toString(36)}.${hash32(`~${text}`).toString(36)}`;
}

type DocRow = {
  id: number;
  prefix: string;
  embed_hash: string | null;
  vector_hash: string | null;
};

function docOf(sql: SqlStorage, key: string): DocRow | undefined {
  return sql
    .exec<DocRow>(
      "SELECT id, prefix, embed_hash, vector_hash FROM search_docs WHERE key = ?",
      key,
    )
    .toArray()[0];
}

function queueVector(sql: SqlStorage, key: string): void {
  sql.exec(
    `INSERT INTO search_vector_queue (key, gen) VALUES (?, 1)
     ON CONFLICT (key) DO UPDATE SET gen = gen + 1`,
    key,
  );
}

/**
 * Derives `key`'s index entry from its current version: indexed when it
 * is live, under an indexed prefix, not a large value, and in a slot this
 * shard holds; removed otherwise. Queues its vector when that changes.
 * Synchronous; the caller runs it in a transaction.
 */
export function refreshKey(
  sql: SqlStorage,
  key: string,
  prefixes: readonly SearchPrefix[],
  vectors: boolean,
  now: number,
): void {
  const doc = docOf(sql, key);
  const covering = coveringPrefix(prefixes, key);
  const slot = slotOf(key);
  const state = findSlot(sql, slot)?.state;
  const item =
    covering !== null && state !== undefined && HELD_STATES.has(state)
      ? latestItem(sql, key, now)
      : null;
  if (
    covering === null ||
    item === null ||
    item.value === null ||
    item.version === null ||
    (item.blob ?? null) !== null
  ) {
    if (doc !== undefined) {
      sql.exec("DELETE FROM search_fts WHERE rowid = ?", doc.id);
      sql.exec("DELETE FROM search_docs WHERE id = ?", doc.id);
      if (vectors && doc.vector_hash !== null) {
        queueVector(sql, key);
      }
    }
    return;
  }
  const body =
    covering.text === null ? "" : extractText(item.value, covering.text);
  const embedText =
    covering.embed === null
      ? ""
      : extractText(item.value, covering.embed).slice(0, EMBED_MAX_CHARS);
  const embedHash = embedText === "" ? null : textHash(embedText);
  let id: number;
  if (doc === undefined) {
    id = sql
      .exec<{ id: number }>(
        `INSERT INTO search_docs (key, prefix, slot, seq, embed_hash, vector_hash)
         VALUES (?, ?, ?, ?, ?, NULL) RETURNING id`,
        key,
        covering.prefix,
        slot,
        item.version,
        embedHash,
      )
      .one().id;
  } else {
    id = doc.id;
    sql.exec(
      "UPDATE search_docs SET prefix = ?, slot = ?, seq = ?, embed_hash = ? WHERE id = ?",
      covering.prefix,
      slot,
      item.version,
      embedHash,
      id,
    );
    sql.exec("DELETE FROM search_fts WHERE rowid = ?", id);
  }
  if (body !== "") {
    sql.exec("INSERT INTO search_fts (rowid, body) VALUES (?, ?)", id, body);
  }
  if (vectors && embedHash !== (doc?.vector_hash ?? null)) {
    queueVector(sql, key);
  }
}

/** What one indexing step did. */
export interface IndexReport {
  /** Change records the cursor moved past. */
  readonly records: number;
  /** Keys derived again. */
  readonly keys: number;
  /** Whether the log had lost records ahead of the cursor (rebuilt). */
  readonly gap: boolean;
}

/**
 * Reads the next batch of the log above `indexed_lsn`, derives the
 * entries of the keys it touched again, and moves the cursor past it.
 * A gap ahead of the cursor (records truncated by code that did not keep
 * them for the index, a rollback) rebuilds every prefix from the data.
 * Synchronous: run it in one transaction.
 */
export function indexLog(sql: SqlStorage, now: number): IndexReport {
  const state = readSearchState(sql);
  if (!state.active) {
    return { records: 0, keys: 0, gap: false };
  }
  const batch = readLogAfter(
    sql,
    state.indexedLsn,
    SEARCH_LOG_BATCH_RECORDS,
    SEARCH_LOG_BATCH_BYTES,
  );
  const first = batch[0];
  const last = batch.at(-1);
  // Records missing ahead of the cursor: before the first one read, or
  // all of them when none is left though the log went on.
  const gap =
    first === undefined
      ? currentLsn(sql) > state.indexedLsn
      : first.lsn > state.indexedLsn + 1;
  if (gap) {
    rebuildSearchIndex(sql);
    return { records: 0, keys: 0, gap: true };
  }
  if (first === undefined || last === undefined) {
    return { records: 0, keys: 0, gap: false };
  }
  const keys = new Set<string>();
  for (const record of batch) {
    if (record.table === "kv_versions") {
      const key = record.row[0];
      if (typeof key === "string") {
        keys.add(key);
      }
    }
  }
  const prefixes = indexedPrefixes(sql);
  for (const key of keys) {
    refreshKey(sql, key, prefixes, state.vectors, now);
  }
  sql.exec(
    "UPDATE search_state SET indexed_lsn = MAX(indexed_lsn, ?)",
    last.lsn,
  );
  return { records: batch.length, keys: keys.size, gap: false };
}

/**
 * One step of deriving a prefix's entries again from the data, or of
 * removing a dropped prefix's entries. Returns the keys looked at (zero
 * when there is nothing to do). Synchronous: run it in one transaction.
 */
export function backfillStep(
  sql: SqlStorage,
  now: number,
  limit: number = SEARCH_BACKFILL_KEYS,
): number {
  const state = readSearchState(sql);
  if (!state.active) {
    return 0;
  }
  const prefixes = indexedPrefixes(sql);
  const removing = sql
    .exec<{
      prefix: string;
    }>("SELECT prefix FROM search_prefixes WHERE removing = 1 LIMIT 1")
    .toArray()[0];
  if (removing !== undefined) {
    const keys = sql
      .exec<{ key: string }>(
        "SELECT key FROM search_docs WHERE prefix = ? LIMIT ?",
        removing.prefix,
        limit,
      )
      .toArray()
      .map((row) => row.key);
    for (const key of keys) {
      refreshKey(sql, key, prefixes, state.vectors, now);
    }
    // A key still under the dropped prefix (a later write re-derived it
    // under a prefix kept) would have moved; none left: the row goes.
    if (
      sql
        .exec(
          "SELECT 1 FROM search_docs WHERE prefix = ? LIMIT 1",
          removing.prefix,
        )
        .toArray().length === 0
    ) {
      sql.exec("DELETE FROM search_prefixes WHERE prefix = ?", removing.prefix);
      syncSearchActive(sql);
    }
    return Math.max(keys.length, 1);
  }
  const pending = sql
    .exec<{ prefix: string; backfill_after: string }>(
      `SELECT prefix, backfill_after FROM search_prefixes
       WHERE removing = 0 AND backfill_after IS NOT NULL
       ORDER BY prefix LIMIT 1`,
    )
    .toArray()[0];
  if (pending === undefined) {
    return 0;
  }
  const upper = prefixUpperBound(pending.prefix);
  const keys = (
    upper === null
      ? sql.exec<{ key: string }>(
          `SELECT DISTINCT key FROM kv_versions
           WHERE key > ? AND key >= ? ORDER BY key LIMIT ?`,
          pending.backfill_after,
          pending.prefix,
          limit,
        )
      : sql.exec<{ key: string }>(
          `SELECT DISTINCT key FROM kv_versions
           WHERE key > ? AND key >= ? AND key < ? ORDER BY key LIMIT ?`,
          pending.backfill_after,
          pending.prefix,
          upper,
          limit,
        )
  )
    .toArray()
    .map((row) => row.key);
  for (const key of keys) {
    refreshKey(sql, key, prefixes, state.vectors, now);
  }
  // The entries of keys gone from the data before this rebuild: those in
  // the range this step covered that it did not see.
  const lastKey = keys.at(-1);
  const finished = lastKey === undefined || keys.length < limit;
  const seen = new Set(keys);
  const stale = (
    finished
      ? upper === null
        ? sql.exec<{ key: string }>(
            "SELECT key FROM search_docs WHERE key > ? AND key >= ?",
            pending.backfill_after,
            pending.prefix,
          )
        : sql.exec<{ key: string }>(
            "SELECT key FROM search_docs WHERE key > ? AND key >= ? AND key < ?",
            pending.backfill_after,
            pending.prefix,
            upper,
          )
      : sql.exec<{ key: string }>(
          "SELECT key FROM search_docs WHERE key > ? AND key >= ? AND key <= ?",
          pending.backfill_after,
          pending.prefix,
          lastKey,
        )
  )
    .toArray()
    .map((row) => row.key)
    .filter((key) => !seen.has(key));
  for (const key of stale) {
    refreshKey(sql, key, prefixes, state.vectors, now);
  }
  sql.exec(
    "UPDATE search_prefixes SET backfill_after = ? WHERE prefix = ?",
    finished ? null : lastKey,
    pending.prefix,
  );
  return Math.max(keys.length, 1);
}

/** Whether the alarm has indexing work: log above the cursor, a backfill. */
export function hasSearchWork(sql: SqlStorage): boolean {
  const state = readSearchState(sql);
  if (!state.active) {
    return false;
  }
  return (
    sql
      .exec("SELECT 1 FROM changelog WHERE lsn > ? LIMIT 1", state.indexedLsn)
      .toArray().length > 0 ||
    sql
      .exec(
        "SELECT 1 FROM search_prefixes WHERE backfill_after IS NOT NULL OR removing = 1 LIMIT 1",
      )
      .toArray().length > 0
  );
}

/** Keys waiting for their vector. */
export function vectorQueueLength(sql: SqlStorage): number {
  return sql
    .exec<{ n: number }>("SELECT COUNT(*) AS n FROM search_vector_queue")
    .one().n;
}

/** The words of `text`, normalized as the index's tokenizer does. */
function wordsOf(text: string): { word: string; start: number; end: number }[] {
  return [...text.matchAll(/[\p{L}\p{N}_]+/gu)].map((match) => ({
    word: normalizeWord(match[0]),
    start: match.index,
    end: match.index + match[0].length,
  }));
}

/** Lower case, without diacritics (as `unicode61` folds them). */
function normalizeWord(word: string): string {
  return word.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

/**
 * A rough stem, close to what `porter` makes of common endings, so that a
 * hit's own words are matched as the index matched them: "energies" and
 * "energy" are one word. Only for scoring and snippets.
 */
function stemOf(word: string): string {
  for (const [ending, replacement] of [
    ["ies", "i"],
    ["sses", "ss"],
    ["ing", ""],
    ["ed", ""],
    ["es", ""],
    ["s", ""],
    ["y", "i"],
  ] as const) {
    if (word.length - ending.length >= 3 && word.endsWith(ending)) {
      return word.slice(0, -ending.length) + replacement;
    }
  }
  return word;
}

/** A query's words: at most MAX_QUERY_TERMS. */
export function queryTerms(query: string): string[] {
  return (query.match(/[\p{L}\p{N}_]+/gu) ?? []).slice(0, MAX_QUERY_TERMS);
}

/**
 * Turns a free-text query into an FTS5 expression: its words, each quoted
 * (so no FTS5 syntax gets through), any of them matching, the last also as
 * a prefix. Null when it has no word.
 */
export function ftsQuery(query: string): string | null {
  const terms = queryTerms(query);
  if (terms.length === 0) {
    return null;
  }
  return terms
    .map((term, index) =>
      index === terms.length - 1 ? `"${term}"*` : `"${term}"`,
    )
    .join(" OR ");
}

/** Which of `text`'s words match a query's terms (the last as a prefix). */
function matchedWords(
  text: string,
  query: string,
): { words: ReturnType<typeof wordsOf>; hits: boolean[]; terms: number } {
  const terms = queryTerms(query).map(normalizeWord);
  const stems = terms.map(stemOf);
  const last = terms.at(-1) ?? "";
  const words = wordsOf(text);
  const matched = new Set<number>();
  const hits = words.map(({ word }) => {
    const stem = stemOf(word);
    let hit = false;
    stems.forEach((termStem, index) => {
      if (
        stem === termStem ||
        (index === terms.length - 1 && word.startsWith(last))
      ) {
        matched.add(index);
        hit = true;
      }
    });
    return hit;
  });
  return { words, hits, terms: matched.size };
}

/**
 * A text hit's score, from its own text alone (never from other keys, so
 * a caller learns nothing of keys outside its scope from it): the number
 * of the query's words it has, plus the share of its words that match
 * (below 1). Higher is better.
 */
export function scoreText(text: string, query: string): number {
  const { words, hits, terms } = matchedWords(text, query);
  if (words.length === 0) {
    return 0;
  }
  return terms + hits.filter(Boolean).length / words.length;
}

/**
 * The words of `text` around its first match, matches in `**`, with `…`
 * where it was cut; null when nothing matches.
 */
export function snippetOf(text: string, query: string): string | null {
  const { words, hits } = matchedWords(text, query);
  const first = hits.indexOf(true);
  if (first === -1) {
    return null;
  }
  const from = Math.max(0, Math.min(first - 3, words.length - SNIPPET_WORDS));
  const to = Math.min(words.length, from + SNIPPET_WORDS);
  let out = from > 0 ? "…" : "";
  for (let index = from; index < to; index++) {
    const word = words[index];
    if (word === undefined) {
      break;
    }
    if (index > from) {
      out += text.slice(words[index - 1]?.end ?? word.start, word.start);
    }
    const shown = text.slice(word.start, word.end);
    out += hits[index] === true ? `**${shown}**` : shown;
  }
  if (to < words.length) {
    out += "…";
  }
  return out.replace(/\s+/g, " ");
}

/** One hit of the text index, checked against the data. */
export interface TextHit {
  readonly key: string;
  readonly version: number;
  /** Higher is better: {@link scoreText}. */
  readonly score: number;
  /**
   * The matching words in context, from the returned version: only when
   * the index holds that version (otherwise the hit may be stale).
   */
  readonly snippet?: string;
}

/**
 * Full-text search of the keys under `prefixes` (the request's scope,
 * already narrowed to the token's) that this shard serves. The scope is
 * applied in the query, as a key range per prefix; of each prefix's
 * matches, the first SEARCH_TEXT_CANDIDATES by key are checked again
 * (under one of `prefixes`, in a served slot, live now, with the current
 * version) and scored from their own text. Nothing returned, nor its
 * order, depends on a key outside `prefixes`; what remains is the time
 * MATCH takes over the shard's whole index (THREAT-MODEL.md, N14).
 */
export function searchTextIndex(
  sql: SqlStorage,
  request: {
    readonly query: string;
    readonly prefixes: readonly string[];
    readonly limit: number;
  },
  now: number,
): TextHit[] {
  const match = ftsQuery(request.query);
  if (match === null || request.limit < 1) {
    return [];
  }
  const indexed = indexedPrefixes(sql);
  const found = new Map<string, TextHit>();
  for (const prefix of request.prefixes) {
    const upper = prefixUpperBound(prefix);
    const rows = (
      upper === null
        ? sql.exec<{ key: string; seq: number }>(
            `SELECT d.key AS key, d.seq AS seq
             FROM search_fts JOIN search_docs AS d ON d.id = search_fts.rowid
             WHERE search_fts MATCH ? AND d.key >= ?
             ORDER BY d.key LIMIT ?`,
            match,
            prefix,
            SEARCH_TEXT_CANDIDATES,
          )
        : sql.exec<{ key: string; seq: number }>(
            `SELECT d.key AS key, d.seq AS seq
             FROM search_fts JOIN search_docs AS d ON d.id = search_fts.rowid
             WHERE search_fts MATCH ? AND d.key >= ? AND d.key < ?
             ORDER BY d.key LIMIT ?`,
            match,
            prefix,
            upper,
            SEARCH_TEXT_CANDIDATES,
          )
    ).toArray();
    for (const row of rows) {
      if (found.has(row.key)) {
        continue;
      }
      const hit = checkHit(sql, row.key, request.prefixes, now);
      const spec = coveringPrefix(indexed, row.key)?.text ?? null;
      if (hit === null || spec === null) {
        continue;
      }
      const text = extractText(hit.preview, spec);
      const snippet =
        row.seq === hit.version ? snippetOf(text, request.query) : null;
      found.set(row.key, {
        key: row.key,
        version: hit.version,
        score: scoreText(text, request.query),
        ...(snippet === null ? {} : { snippet }),
      });
    }
  }
  return [...found.values()]
    .sort((a, b) => b.score - a.score || compareKeys(a.key, b.key))
    .slice(0, request.limit);
}

/**
 * Whether `key` may be returned: under one of `prefixes`, in a slot this
 * shard serves, live now. Its current version and value, or null.
 */
function checkHit(
  sql: SqlStorage,
  key: string,
  prefixes: readonly string[],
  now: number,
): { version: number; preview: string } | null {
  if (!prefixes.some((prefix) => key.startsWith(prefix))) {
    return null;
  }
  const state = findSlot(sql, slotOf(key))?.state;
  if (state === undefined || !SERVED_STATES.has(state)) {
    return null;
  }
  const item = latestItem(sql, key, now);
  if (item.value === null || item.version === null) {
    return null;
  }
  return { version: item.version, preview: item.value };
}

/** A vector hit, checked against the data (see {@link checkVectorHits}). */
export interface CheckedHit {
  readonly key: string;
  readonly version: number;
  readonly snippet: string;
}

/**
 * Checks hits from the vector index against the data and the scope: each
 * under one of `prefixes` and under an indexed prefix with vectors, live
 * now; what fails is dropped. The keys were routed here by the Worker's
 * map: one this shard does not serve (a slot or a placement's keys moved
 * since that map) is refused as for a read, `stale_map` or
 * `slot_migrating`, so that the Worker asks its holder instead of
 * dropping the hit unsaid. A slot being exported still serves reads.
 * @throws DomainError `stale_map`, `slot_migrating`.
 */
export function checkVectorHits(
  sql: SqlStorage,
  keys: readonly string[],
  prefixes: readonly string[],
  now: number,
): CheckedHit[] {
  const bySlot = new Map<number, string[]>();
  for (const key of keys) {
    const slot = slotOf(key);
    bySlot.set(slot, [...(bySlot.get(slot) ?? []), key]);
  }
  for (const [slot, slotKeys] of bySlot) {
    const record = findSlot(sql, slot);
    if (record?.state === "exporting") {
      requireServes(record, slotKeys);
    } else {
      requireOwned(sql, slot, slotKeys);
    }
  }
  const indexed = indexedPrefixes(sql).filter((entry) => entry.embed !== null);
  const out: CheckedHit[] = [];
  for (const key of keys) {
    if (coveringPrefix(indexed, key) === null) {
      continue;
    }
    const hit = checkHit(sql, key, prefixes, now);
    if (hit !== null) {
      out.push({
        key,
        version: hit.version,
        snippet: hit.preview.slice(0, PREVIEW_CHARS),
      });
    }
  }
  return out;
}

/** One piece of vector work (see {@link vectorWork}). */
export type VectorTask =
  | {
      readonly key: string;
      readonly gen: number;
      readonly action: "upsert";
      readonly text: string;
      readonly textSum: string;
      readonly slot: number;
    }
  | { readonly key: string; readonly gen: number; readonly action: "delete" };

/**
 * The next vector work: up to `limit` queued keys, each to upsert (an
 * entry with text to embed, in a slot this shard holds) or delete (no
 * such entry: this shard's own vector of the key goes, whoever owns the
 * slot now).
 */
export function vectorWork(
  sql: SqlStorage,
  limit: number,
  now: number,
): VectorTask[] {
  const prefixes = indexedPrefixes(sql);
  return sql
    .exec<{ key: string; gen: number }>(
      "SELECT key, gen FROM search_vector_queue ORDER BY rowid LIMIT ?",
      limit,
    )
    .toArray()
    .map((row): VectorTask => {
      const slot = slotOf(row.key);
      const state = findSlot(sql, slot)?.state;
      const doc = docOf(sql, row.key);
      const covering = coveringPrefix(prefixes, row.key);
      if (
        doc !== undefined &&
        doc.embed_hash !== null &&
        covering?.embed !== null &&
        covering !== null &&
        state !== undefined &&
        HELD_STATES.has(state)
      ) {
        const item = latestItem(sql, row.key, now);
        const embed = covering.embed;
        if (item.value !== null && embed !== null) {
          const text = extractText(item.value, embed).slice(0, EMBED_MAX_CHARS);
          return {
            key: row.key,
            gen: row.gen,
            action: "upsert",
            text,
            textSum: textHash(text),
            slot,
          };
        }
      }
      return { key: row.key, gen: row.gen, action: "delete" };
    });
}

/**
 * Records vector work done: forgets each queued key still at the
 * generation the work was read at, and notes what the vector index holds
 * now. Synchronous.
 */
export function finishVectorWork(
  sql: SqlStorage,
  done: readonly { key: string; gen: number; textSum: string | null }[],
): void {
  for (const task of done) {
    sql.exec(
      "DELETE FROM search_vector_queue WHERE key = ? AND gen = ?",
      task.key,
      task.gen,
    );
    sql.exec(
      "UPDATE search_docs SET vector_hash = ? WHERE key = ?",
      task.textSum,
      task.key,
    );
  }
}

/** The index's progress, for a search's answer and the admin status. */
export interface SearchProgress {
  readonly indexedLsn: number;
  readonly currentLsn: number;
  /** Prefixes being derived again (or removed). */
  readonly rebuilding: number;
  /** Keys waiting for their vector. */
  readonly vectorQueue: number;
  /** Keys in the index. */
  readonly documents: number;
}

export function searchProgress(sql: SqlStorage): SearchProgress {
  return {
    indexedLsn: readSearchState(sql).indexedLsn,
    currentLsn: currentLsn(sql),
    rebuilding: sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM search_prefixes WHERE backfill_after IS NOT NULL OR removing = 1",
      )
      .one().n,
    vectorQueue: vectorQueueLength(sql),
    documents: sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM search_docs")
      .one().n,
  };
}

/**
 * The index's progress as far as `prefixes` (a search's scope) go, so that
 * a caller learns nothing of the writes of keys outside them: change
 * records of keys under them the index has not read yet (counted up to
 * SEARCH_LAG_COUNT_MAX), indexed prefixes overlapping them being derived
 * again, and their keys waiting for a vector.
 */
export interface ScopedProgress {
  readonly lagRecords: number;
  readonly rebuilding: number;
  readonly vectorQueue: number;
}

export function searchProgressIn(
  sql: SqlStorage,
  prefixes: readonly string[],
): ScopedProgress {
  const { indexedLsn } = readSearchState(sql);
  // One pass over the next SEARCH_LAG_SCAN_RECORDS records the index has
  // not read, however many prefixes the scope names: a search's cost does
  // not grow with the index's lag times its prefixes. Past them, the
  // count is a lower bound (docs/api.md, "Search").
  const unread = sql
    .exec<{ key: string | null }>(
      `SELECT json_extract(row, '$[0]') AS key FROM changelog
       WHERE lsn > ? AND lsn <= ? AND tbl = 'kv_versions'`,
      indexedLsn,
      indexedLsn + SEARCH_LAG_SCAN_RECORDS,
    )
    .toArray();
  const bounds = prefixes.map((prefix) => ({
    prefix,
    upper: prefixUpperBound(prefix),
  }));
  let lagRecords = 0;
  for (const { key } of unread) {
    if (
      typeof key === "string" &&
      bounds.some(
        ({ prefix, upper }) =>
          compareKeys(key, prefix) >= 0 &&
          (upper === null || compareKeys(key, upper) < 0),
      )
    ) {
      lagRecords += 1;
    }
  }
  let vectorQueue = 0;
  for (const prefix of prefixes) {
    const upper = prefixUpperBound(prefix);
    vectorQueue += (
      upper === null
        ? sql.exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM search_vector_queue WHERE key >= ?",
            prefix,
          )
        : sql.exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM search_vector_queue WHERE key >= ? AND key < ?",
            prefix,
            upper,
          )
    ).one().n;
  }
  const rebuilding = sql
    .exec<{ prefix: string }>(
      "SELECT prefix FROM search_prefixes WHERE backfill_after IS NOT NULL OR removing = 1",
    )
    .toArray()
    .filter((row) =>
      prefixes.some((prefix) => prefixesOverlap(prefix, row.prefix)),
    ).length;
  return {
    lagRecords: Math.min(lagRecords, SEARCH_LAG_COUNT_MAX),
    rebuilding,
    vectorQueue,
  };
}

/**
 * The slots this shard serves reads for, and the placement restrictions
 * of those it serves only in part (slots/ownership.ts): what a search
 * spanning shards checks it covered (router.ts callEveryShard).
 */
export function servedSlots(sql: SqlStorage): {
  readonly servedSlots: number[];
  readonly restrictions?: SlotRestriction[];
} {
  const records = servedSlotRecords(sql);
  const restrictions = records.flatMap((record) => record.restrictions ?? []);
  return {
    servedSlots: records.map((record) => record.slot),
    ...(restrictions.length === 0 ? {} : { restrictions }),
  };
}
