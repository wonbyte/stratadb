/**
 * Refusing a search that no index covers without asking every shard.
 *
 * POST /search learns which prefixes are indexed from the shards it asks
 * (src/routes/search.ts), so a search no index covers used to cost a call
 * to every shard before its `search_unavailable`. The Directory now
 * publishes the indexed prefixes to Workers KV whenever the settings
 * change, before it answers the operator (`publishSearchPrefixes`,
 * src/directory/store.ts; the record in src/backup/feeds.ts). This module
 * reads that record, at most once per SEARCH_COVERAGE_TTL_MS per isolate,
 * and remembers the searches the shards refused.
 *
 * When a search is refused without asking
 *  Only when both hold: the record says no prefix of the right kind (text,
 *  or embed) overlaps the searched prefixes, and the shards refused the
 *  same search (mode and prefixes) at the same record version less than
 *  SEARCH_REFUSAL_TTL_MS ago, in this isolate. Otherwise the shards are
 *  asked, as before. With no record (a Directory from before it, or KV
 *  unreadable) the shards are always asked.
 *
 * How stale it can be
 *  A refusal reused here was given by the shards at most
 *  SEARCH_REFUSAL_TTL_MS (30 s) before, so a prefix indexed since is
 *  served at most that long after its PUT /admin/search answered, however
 *  late KV is and even if the record was never written (a failed publish,
 *  or settings changed by an older release during a rollback). Sooner in
 *  practice: a new record (a new version) drops every reused refusal, and
 *  the isolate that served the PUT takes the new record at once
 *  (`rememberPublishedSearch`).
 */

import {
  parsePublishedSearch,
  prefixesOverlap,
  SEARCH_PREFIXES_KV_KEY,
  type PublishedSearch,
} from "../backup/feeds";
import { errorNameFields, log } from "../core/log";
import { compareKeys } from "../kv/kv";

/** How long an isolate keeps the published record, in milliseconds. */
export const SEARCH_COVERAGE_TTL_MS = 30_000;
/** How long a refusal by the shards is reused, in milliseconds. */
export const SEARCH_REFUSAL_TTL_MS = 30_000;
/** Most refusals remembered per isolate (the oldest go first). */
export const MAX_SEARCH_REFUSALS = 256;

/** What the search needs an index for. */
export type SearchNeed = "text" | "embed";

/** The isolate's copy of the record (null: none, or unreadable). */
let record: { value: PublishedSearch | null; loadedAt: number } | null = null;
/** Searches the shards refused: key → the record version and when. */
const refusals = new Map<string, { version: number; at: number }>();

/** Forgets the record and the refusals. For tests. */
export function clearSearchCoverageCache(): void {
  record = null;
  refusals.clear();
}

/** Takes a record this isolate just published (an admin change). */
export function rememberPublishedSearch(value: PublishedSearch): void {
  // Date.now() is used for cache expiry only.
  record = { value, loadedAt: Date.now() };
  refusals.clear();
}

async function publishedSearch(
  shardMap: KVNamespace,
): Promise<PublishedSearch | null> {
  // Date.now() is used for cache expiry only.
  const now = Date.now();
  if (record !== null && now - record.loadedAt < SEARCH_COVERAGE_TTL_MS) {
    return record.value;
  }
  let value: PublishedSearch | null = null;
  try {
    value = parsePublishedSearch(
      await shardMap.get(SEARCH_PREFIXES_KV_KEY, "json"),
    );
  } catch (error) {
    log("warn", "search prefixes unavailable", errorNameFields(error));
  }
  if (value === null || record?.value?.version !== value.version) {
    refusals.clear();
  }
  record = { value, loadedAt: now };
  return value;
}

function refusalKey(need: SearchNeed, prefixes: readonly string[]): string {
  return JSON.stringify([need, [...prefixes].sort(compareKeys)]);
}

/**
 * Whether the search can be refused without asking the shards (see the
 * module comment). Reads `shardMap` (the SHARD_MAP namespace) at most
 * once per SEARCH_COVERAGE_TTL_MS.
 */
export async function knownUncovered(
  shardMap: KVNamespace,
  need: SearchNeed,
  prefixes: readonly string[],
): Promise<boolean> {
  const published = await publishedSearch(shardMap);
  if (published === null) {
    return false;
  }
  const covered = published.prefixes.some(
    (entry) =>
      (need === "text" ? entry.text : entry.embed) &&
      prefixes.some((prefix) => prefixesOverlap(prefix, entry.prefix)),
  );
  if (covered) {
    return false;
  }
  const refused = refusals.get(refusalKey(need, prefixes));
  // Date.now() is used for expiry only.
  return (
    refused !== undefined &&
    refused.version === published.version &&
    Date.now() - refused.at < SEARCH_REFUSAL_TTL_MS
  );
}

/** Remembers that the shards refused this search (no index covers it). */
export function rememberRefusal(
  need: SearchNeed,
  prefixes: readonly string[],
): void {
  const version = record?.value?.version;
  if (version === undefined) {
    return;
  }
  const key = refusalKey(need, prefixes);
  refusals.delete(key);
  if (refusals.size >= MAX_SEARCH_REFUSALS) {
    const oldest = refusals.keys().next().value;
    if (oldest !== undefined) {
      refusals.delete(oldest);
    }
  }
  // Date.now() is used for expiry only.
  refusals.set(key, { version, at: Date.now() });
}
