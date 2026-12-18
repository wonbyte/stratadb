/**
 * The operator's feed settings: which key prefixes are indexed for search
 * (search-index.ts) and which are pushed to a Cloudflare Queue (push.ts).
 * Both are off until an operator enables a prefix (`PUT /admin/search/...`,
 * `PUT /admin/push/...`, src/routes/admin.ts).
 *
 * Where they live
 *  The Directory keeps the one authoritative copy, with a version that
 *  rises on every change (src/directory/directory.ts `setFeedPrefix`), and
 *  hands it to every shard of the map (`applyFeeds`), again after a
 *  rebalance adds one. Each shard keeps the newest copy it was given in
 *  `feed_config` and works from it alone: a write never reads it, and a
 *  shard that was never given one does nothing for either feed.
 *
 * Nothing here runs a query on the write path.
 */

import { DomainError } from "../core/errors";
import { isObject, validatePrefix } from "../core/validation";
import { compareKeys } from "../kv/kv";

/**
 * Which part of a value is indexed: `"value"` for all of it (every string
 * and number in a JSON value, or the text itself when it is not JSON), or
 * a list of JSON field paths (`"title"`, `"author.name"`).
 */
export type FieldSpec = "value" | readonly string[];

/** One prefix indexed for search. */
export interface SearchPrefix {
  readonly prefix: string;
  /** What goes into the full-text index (FTS5 in each shard); null: none. */
  readonly text: FieldSpec | null;
  /** What is embedded into the vector index (Vectorize); null: none. */
  readonly embed: FieldSpec | null;
}

/** One prefix pushed to the changes queue. */
export interface PushPrefix {
  readonly prefix: string;
  /**
   * Whether messages carry values (up to PUSH_VALUE_MAX_BYTES; a larger one
   * is sent as `{large: true, size}`), or only keys and versions.
   */
  readonly values: boolean;
}

/** The whole of the feed settings, as stored and as handed to shards. */
export interface FeedsConfig {
  /** Rises on every change; a shard keeps the highest it was given. */
  readonly version: number;
  /** Sorted by prefix. */
  readonly search: readonly SearchPrefix[];
  /** Sorted by prefix. */
  readonly push: readonly PushPrefix[];
}

/** No feed enabled: what a shard and the Directory start with. */
export const NO_FEEDS: FeedsConfig = { version: 0, search: [], push: [] };

/**
 * The search prefixes as the Directory publishes them to Workers KV (the
 * SHARD_MAP namespace, at SEARCH_PREFIXES_KV_KEY) whenever the settings
 * change, before it answers the operator: what a Worker reads to refuse a
 * search that no index covers without asking every shard
 * (src/worker/search-coverage.ts). A hint, like the shard map: KV is
 * eventually consistent, so a Worker trusts a refusal it reads here only
 * as far as search-coverage.ts says.
 */
export interface PublishedSearch {
  /** The settings' version (FeedsConfig.version). */
  readonly version: number;
  readonly prefixes: readonly {
    readonly prefix: string;
    readonly text: boolean;
    readonly embed: boolean;
  }[];
}

/** The KV key of the published search prefixes. */
export const SEARCH_PREFIXES_KV_KEY = "search-prefixes";

/** What the Directory publishes of `config`. */
export function publishedSearchOf(config: FeedsConfig): PublishedSearch {
  return {
    version: config.version,
    prefixes: config.search.map((entry) => ({
      prefix: entry.prefix,
      text: entry.text !== null,
      embed: entry.embed !== null,
    })),
  };
}

/** A published record read back, or null when it is not one. */
export function parsePublishedSearch(raw: unknown): PublishedSearch | null {
  if (
    !isObject(raw) ||
    typeof raw["version"] !== "number" ||
    !Array.isArray(raw["prefixes"])
  ) {
    return null;
  }
  const prefixes: PublishedSearch["prefixes"][number][] = [];
  const listed: readonly unknown[] = raw["prefixes"];
  for (const entry of listed) {
    if (
      !isObject(entry) ||
      typeof entry["prefix"] !== "string" ||
      typeof entry["text"] !== "boolean" ||
      typeof entry["embed"] !== "boolean"
    ) {
      return null;
    }
    prefixes.push({
      prefix: entry["prefix"],
      text: entry["text"],
      embed: entry["embed"],
    });
  }
  return { version: raw["version"], prefixes };
}

/** Most prefixes per feed. */
export const MAX_FEED_PREFIXES = 64;
/** Most field paths per spec, and the longest path. */
export const MAX_FIELD_PATHS = 16;
export const MAX_FIELD_PATH_CHARS = 128;

/**
 * Validates one field spec from an operator's body: `true` (the whole
 * value), a non-empty list of dotted paths, or absent/false/null (none).
 * @throws DomainError `invalid_request`.
 */
export function parseFieldSpec(raw: unknown, label: string): FieldSpec | null {
  if (raw === undefined || raw === null || raw === false) {
    return null;
  }
  if (raw === true || raw === "value") {
    return "value";
  }
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > MAX_FIELD_PATHS ||
    !raw.every(
      (path): path is string =>
        typeof path === "string" &&
        path.length > 0 &&
        path.length <= MAX_FIELD_PATH_CHARS &&
        path.isWellFormed() &&
        path.split(".").every((segment) => segment.length > 0),
    )
  ) {
    throw new DomainError(
      "invalid_request",
      `${label} must be true (the whole value) or 1 to ${MAX_FIELD_PATHS} JSON field paths such as "title" or "author.name"`,
    );
  }
  return [...new Set(raw)];
}

/**
 * The body of `PUT /admin/search/<prefix>`: `{text?, embed?}`, at least
 * one of them. With neither field, `text: true`.
 * @throws DomainError `invalid_request`.
 */
export function parseSearchSettings(
  prefix: string,
  body: Record<string, unknown>,
): SearchPrefix {
  validatePrefix(prefix);
  const { text, embed, ...rest } = body;
  if (Object.keys(rest).length > 0) {
    throw new DomainError("invalid_request", "the body takes text and embed");
  }
  const parsed = {
    prefix,
    text:
      text === undefined && embed === undefined
        ? ("value" as const)
        : parseFieldSpec(text, "text"),
    embed: parseFieldSpec(embed, "embed"),
  };
  if (parsed.text === null && parsed.embed === null) {
    throw new DomainError(
      "invalid_request",
      "index the prefix for text, embed, or both",
    );
  }
  return parsed;
}

/**
 * The body of `PUT /admin/push/<prefix>`: `{values?}` (default true).
 * @throws DomainError `invalid_request`.
 */
export function parsePushSettings(
  prefix: string,
  body: Record<string, unknown>,
): PushPrefix {
  validatePrefix(prefix);
  const { values, ...rest } = body;
  if (Object.keys(rest).length > 0) {
    throw new DomainError("invalid_request", "the body takes values");
  }
  if (values !== undefined && typeof values !== "boolean") {
    throw new DomainError("invalid_request", "values must be a boolean");
  }
  return { prefix, values: values ?? true };
}

function parseStoredSpec(raw: unknown): FieldSpec | null {
  if (raw === "value") {
    return "value";
  }
  if (Array.isArray(raw) && raw.every((path) => typeof path === "string")) {
    return raw;
  }
  return null;
}

/**
 * Reads a stored or handed-over configuration. Anything malformed reads
 * as {@link NO_FEEDS}: a feed that cannot be read is off.
 */
export function parseFeeds(raw: unknown): FeedsConfig {
  if (!isObject(raw)) {
    return NO_FEEDS;
  }
  const { version, search, push } = raw;
  if (
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    !Array.isArray(search) ||
    !Array.isArray(push)
  ) {
    return NO_FEEDS;
  }
  const searchPrefixes: SearchPrefix[] = [];
  for (const entry of search) {
    if (isObject(entry) && typeof entry.prefix === "string") {
      const text = parseStoredSpec(entry.text);
      const embed = parseStoredSpec(entry.embed);
      if (text !== null || embed !== null) {
        searchPrefixes.push({ prefix: entry.prefix, text, embed });
      }
    }
  }
  const pushPrefixes: PushPrefix[] = [];
  for (const entry of push) {
    if (isObject(entry) && typeof entry.prefix === "string") {
      pushPrefixes.push({
        prefix: entry.prefix,
        values: entry.values === true,
      });
    }
  }
  return { version, search: searchPrefixes, push: pushPrefixes };
}

/**
 * The configuration with one prefix of one feed set (`settings`) or
 * removed (null), and the version raised.
 * @throws DomainError `invalid_request` past MAX_FEED_PREFIXES.
 */
export function withFeedPrefix(
  config: FeedsConfig,
  change:
    | {
        readonly feed: "search";
        readonly prefix: string;
        readonly settings: SearchPrefix | null;
      }
    | {
        readonly feed: "push";
        readonly prefix: string;
        readonly settings: PushPrefix | null;
      },
): FeedsConfig {
  const byPrefix = (a: { prefix: string }, b: { prefix: string }) =>
    compareKeys(a.prefix, b.prefix);
  if (change.feed === "search") {
    const search = config.search.filter(
      (entry) => entry.prefix !== change.prefix,
    );
    if (change.settings !== null) {
      search.push(change.settings);
    }
    if (search.length > MAX_FEED_PREFIXES) {
      throw new DomainError(
        "invalid_request",
        `at most ${MAX_FEED_PREFIXES} prefixes may be indexed for search`,
      );
    }
    search.sort(byPrefix);
    return { ...config, version: config.version + 1, search };
  }
  const push = config.push.filter((entry) => entry.prefix !== change.prefix);
  if (change.settings !== null) {
    push.push(change.settings);
  }
  if (push.length > MAX_FEED_PREFIXES) {
    throw new DomainError(
      "invalid_request",
      `at most ${MAX_FEED_PREFIXES} prefixes may be pushed`,
    );
  }
  push.sort(byPrefix);
  return { ...config, version: config.version + 1, push };
}

/**
 * The longest of `entries`' prefixes that `key` starts with, or null.
 * The same test as a token's key scope (src/worker/scope.ts).
 */
export function coveringPrefix<T extends { readonly prefix: string }>(
  entries: readonly T[],
  key: string,
): T | null {
  let best: T | null = null;
  for (const entry of entries) {
    if (
      key.startsWith(entry.prefix) &&
      (best === null || entry.prefix.length > best.prefix.length)
    ) {
      best = entry;
    }
  }
  return best;
}

/**
 * Whether some key could start with both `a` and `b`: one of them starts
 * with the other.
 */
export function prefixesOverlap(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

/**
 * The newest feed settings a shard was given (one row). Not logged: a
 * setting, not data; a promoted copy is given the settings again.
 * Expand-only: code from before it ignores it.
 */
export const FEED_CONFIG_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE feed_config (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     version INTEGER NOT NULL,
     config TEXT NOT NULL
   )`,
  `INSERT INTO feed_config (id, version, config)
   VALUES (1, 0, '{"version":0,"search":[],"push":[]}')`,
];

/** A shard's feed settings. */
export function readFeedConfig(sql: SqlStorage): FeedsConfig {
  const row = sql
    .exec<{ config: string }>("SELECT config FROM feed_config")
    .one();
  try {
    return parseFeeds(JSON.parse(row.config));
  } catch {
    return NO_FEEDS;
  }
}

/**
 * Stores `config` unless the shard has a newer one.
 * @returns whether it was stored.
 */
export function storeFeedConfig(sql: SqlStorage, config: FeedsConfig): boolean {
  return (
    sql
      .exec(
        "UPDATE feed_config SET version = ?, config = ? WHERE version < ? RETURNING version",
        config.version,
        JSON.stringify(config),
        config.version,
      )
      .toArray().length > 0
  );
}
