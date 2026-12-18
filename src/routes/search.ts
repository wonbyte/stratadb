/**
 * POST /search: finds keys by the words in their values (`text`), by
 * meaning (`semantic`), or both (`hybrid`), among the keys the token may
 * read. Only under prefixes an operator indexed (`PUT /admin/search/...`,
 * src/backup/feeds.ts); semantic search needs the `AI` and
 * `SEARCH_VECTORS` bindings too.
 *
 * Scope first (THREAT-MODEL.md, I55)
 *  The token's scope is applied before anything is asked: the request's
 *  prefix must lie inside the token's key prefixes, as a listing's must,
 *  and without one the token's own prefixes are searched
 *  (`requireSearchScope`). Those prefixes bound each shard's full-text
 *  query (a key range per prefix, in SQL) and each vector query (a range
 *  filter on the vector's key), and every hit is checked again, by the
 *  shard that owns it, against them and against the data: live now, with
 *  its current version. A hit outside the scope is never fetched, and
 *  would be dropped if it were.
 *  Nor does anything else in the answer owe to keys outside the scope:
 *  text hits are scored from their own text, ties go by key, and `index`
 *  counts only the scope's keys (search-index.ts `scoreText`,
 *  `searchProgressIn`).
 *
 * Lag
 *  The index follows the data from each shard's alarm, about a second
 *  behind, more while a prefix is rebuilt; the answer's `index` says how
 *  far for the keys searched (`lagRecords`, `rebuilding`, `vectorQueue`). A hit is checked
 *  against the data, so it is never a deleted key or an old version, but
 *  a key written a moment ago may not be found yet.
 */

import { prefixesOverlap, type SearchPrefix } from "../backup/feeds";
import { vectorBindings } from "../backup/feed-bindings";
import type { CheckedHit } from "../backup/search-index";
import { DomainError } from "../core/errors";
import { validatePrefix } from "../core/validation";
import {
  callEveryShard,
  callSharedOwner,
  groupByOwner,
  NOT_COLOCATED,
} from "../cluster/router";
import { compareKeys, prefixUpperBound } from "../kv/kv";
import { slotOf } from "../slots/partition";
import { dispatch, jsonResponse, readJsonObject } from "../worker/http";
import type { RequestContext } from "../worker/http";
import { requireSearchScope } from "../worker/scope";
import {
  knownUncovered,
  rememberRefusal,
  type SearchNeed,
} from "../worker/search-coverage";

/** The path. */
export const SEARCH_PATH = "/search";

/** Most results one search returns, and the default. */
export const MAX_SEARCH_LIMIT = 50;
const DEFAULT_SEARCH_LIMIT = 10;
/** The longest query, in characters. */
export const MAX_QUERY_CHARS = 1_000;
/** The largest body: a query and a prefix. */
const MAX_SEARCH_BODY_BYTES = 8 * 1024;
/** Reciprocal-rank fusion's constant (the usual one). */
export const RRF_K = 60;

export type SearchMode = "text" | "semantic" | "hybrid";

/** One result. */
export interface SearchResult {
  readonly key: string;
  /** The key's current version. */
  readonly version: number;
  /** Higher is better; comparable within one answer only. */
  readonly score: number;
  /** For a text hit, the matching words in context (`**` around them). */
  readonly snippet?: string;
}

interface SearchRequest {
  readonly query: string;
  readonly prefix: string | null;
  readonly mode: SearchMode;
  readonly limit: number;
}

function parseSearchRequest(body: Record<string, unknown>): SearchRequest {
  const { query, prefix, mode, limit, ...rest } = body;
  if (Object.keys(rest).length > 0) {
    throw new DomainError(
      "invalid_request",
      "a search takes query, prefix, mode and limit",
    );
  }
  if (
    typeof query !== "string" ||
    query.trim() === "" ||
    query.length > MAX_QUERY_CHARS ||
    !query.isWellFormed()
  ) {
    throw new DomainError(
      "invalid_request",
      `query must be text of 1 to ${MAX_QUERY_CHARS} characters`,
    );
  }
  if (prefix !== undefined && prefix !== null && typeof prefix !== "string") {
    throw new DomainError("invalid_request", "prefix must be a string");
  }
  if (typeof prefix === "string") {
    validatePrefix(prefix);
  }
  if (
    mode !== undefined &&
    mode !== "text" &&
    mode !== "semantic" &&
    mode !== "hybrid"
  ) {
    throw new DomainError(
      "invalid_request",
      "mode must be text, semantic or hybrid",
    );
  }
  if (
    limit !== undefined &&
    (typeof limit !== "number" ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_SEARCH_LIMIT)
  ) {
    throw new DomainError(
      "invalid_request",
      `limit must be between 1 and ${MAX_SEARCH_LIMIT}`,
    );
  }
  return {
    query,
    prefix: typeof prefix === "string" ? prefix : null,
    mode: mode ?? "text",
    limit: limit ?? DEFAULT_SEARCH_LIMIT,
  };
}

/** The slot a prefix with a whole {hash tag} lives in, or null. */
function taggedSlot(prefix: string): number | null {
  const open = prefix.indexOf("{");
  const close = open === -1 ? -1 : prefix.indexOf("}", open + 1);
  return close > open + 1 ? slotOf(prefix) : null;
}

/**
 * Fuses ranked lists by reciprocal rank: a key's score is the sum over
 * the lists of 1 / (RRF_K + its rank there), rank 1 first.
 */
export function fuseRanks(
  lists: readonly (readonly { key: string }[])[],
): Map<string, number> {
  const scores = new Map<string, number>();
  for (const list of lists) {
    list.forEach((item, index) => {
      scores.set(
        item.key,
        (scores.get(item.key) ?? 0) + 1 / (RRF_K + index + 1),
      );
    });
  }
  return scores;
}

/** Whether `key` is under one of `prefixes` (the scope, checked again). */
function inScope(key: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => key.startsWith(prefix));
}

/** The refusal of a search no index of the kind it needs covers. */
function uncovered(need: SearchNeed): DomainError {
  return need === "text"
    ? new DomainError(
        "search_unavailable",
        "no full-text index covers these keys: an operator enables one with PUT /admin/search/<prefix>",
      )
    : new DomainError(
        "search_unavailable",
        "no vector index covers these keys: an operator enables one with PUT /admin/search/<prefix> and embed",
      );
}

async function search(ctx: RequestContext): Promise<Response> {
  const request = parseSearchRequest(
    await readJsonObject(ctx.request, MAX_SEARCH_BODY_BYTES),
  );
  // The scope, before anything is asked.
  const prefixes = requireSearchScope(ctx, request.prefix);
  if (prefixes.length === 0) {
    return jsonResponse(200, {
      mode: request.mode,
      results: [],
      index: null,
    });
  }
  const tagged = prefixes.map(taggedSlot);
  const slots = tagged.every((slot): slot is number => slot !== null)
    ? [...new Set(tagged)]
    : null;
  const wantText = request.mode !== "semantic";
  const wantVectors = request.mode !== "text";
  const vectors = wantVectors ? vectorBindings(ctx.env) : null;
  if (wantVectors && vectors === null) {
    throw new DomainError(
      "search_unavailable",
      "semantic search is not set up on this deployment (no AI and SEARCH_VECTORS bindings): use mode text",
    );
  }
  // A search the shards refused a moment ago, that the published prefixes
  // still say no index covers, is refused again without asking them
  // (src/worker/search-coverage.ts: at most SEARCH_REFUSAL_TTL_MS stale).
  const need: SearchNeed = wantVectors ? "embed" : "text";
  if (await knownUncovered(ctx.env.SHARD_MAP, need, prefixes)) {
    throw uncovered(need);
  }
  // A scope wholly under placements asks only their shards (router.ts).
  const answers = await callEveryShard(
    ctx.env,
    slots,
    (shard) =>
      shard.searchText({
        query: wantText ? request.query : null,
        prefixes: [...prefixes],
        limit: request.limit * 2,
      }),
    prefixes,
  );
  const indexed = new Map<string, SearchPrefix>();
  for (const answer of answers) {
    for (const entry of answer.indexed) {
      indexed.set(entry.prefix, entry);
    }
  }
  const covering = [...indexed.values()].filter((entry) =>
    prefixes.some((prefix) => prefixesOverlap(prefix, entry.prefix)),
  );
  if (
    !covering.some((entry) =>
      need === "text" ? entry.text !== null : entry.embed !== null,
    )
  ) {
    rememberRefusal(need, prefixes);
    throw uncovered(need);
  }

  // Text hits, best first, one per key (a slot mid-move may answer twice).
  // Each score comes from the hit's own text (search-index.ts
  // `scoreText`), so it is comparable across shards and owes nothing to
  // keys outside the scope; ties go by key.
  const textHits = new Map<
    string,
    { key: string; version: number; score: number; snippet?: string }
  >();
  for (const answer of answers) {
    for (const hit of answer.hits) {
      const seen = textHits.get(hit.key);
      if (
        inScope(hit.key, prefixes) &&
        (seen === undefined || hit.version > seen.version)
      ) {
        textHits.set(hit.key, hit);
      }
    }
  }
  const textRanked = [...textHits.values()].sort(
    (a, b) => b.score - a.score || compareKeys(a.key, b.key),
  );

  // Vector hits, checked by their owners.
  let vectorRanked: { key: string; version: number; score: number }[] = [];
  if (vectors !== null) {
    const [queryVector] = await vectors.embedder.embed([request.query]);
    const nearest = new Map<string, number>();
    const perPrefix = await Promise.all(
      prefixes.map((prefix) =>
        vectors.index.query(
          queryVector ?? [],
          Math.min(MAX_SEARCH_LIMIT, request.limit * 2),
          { from: prefix, to: prefixUpperBound(prefix) },
        ),
      ),
    );
    for (const match of perPrefix.flat()) {
      if (
        match.key !== null &&
        inScope(match.key, prefixes) &&
        match.score > (nearest.get(match.key) ?? -Infinity)
      ) {
        nearest.set(match.key, match.score);
      }
    }
    const checked = new Map<string, number>();
    const check = async (
      group: readonly string[],
      regroup: boolean,
    ): Promise<CheckedHit[]> => {
      const hits = await callSharedOwner(ctx.env, group, (shard) =>
        shard.searchCheck({ keys: group, prefixes: [...prefixes] }),
      );
      if (hits !== NOT_COLOCATED) {
        return hits;
      }
      if (!regroup) {
        // The map changed again meanwhile: these keys go unchecked.
        return [];
      }
      // The map changed meanwhile (a shard answered stale_map): the keys
      // are spread over more shards now, each asked for its own.
      const regrouped = await groupByOwner(ctx.env, group);
      return (
        await Promise.all(regrouped.map((part) => check(part, false)))
      ).flat();
    };
    const groups = await groupByOwner(ctx.env, [...nearest.keys()]);
    const answers = await Promise.all(
      groups.map((group) => check(group, true)),
    );
    for (const hits of answers) {
      for (const hit of hits) {
        if (inScope(hit.key, prefixes)) {
          checked.set(hit.key, hit.version);
        }
      }
    }
    vectorRanked = [...nearest.entries()]
      .flatMap(([key, score]) => {
        const version = checked.get(key);
        return version === undefined ? [] : [{ key, version, score }];
      })
      .sort((a, b) => b.score - a.score || compareKeys(a.key, b.key));
  }

  let results: SearchResult[];
  if (request.mode === "text") {
    results = textRanked;
  } else if (request.mode === "semantic") {
    results = vectorRanked;
  } else {
    const fused = fuseRanks([textRanked, vectorRanked]);
    const versions = new Map<string, number>();
    for (const hit of [...vectorRanked, ...textRanked]) {
      versions.set(hit.key, Math.max(versions.get(hit.key) ?? 0, hit.version));
    }
    results = [...fused.entries()]
      .sort((a, b) => b[1] - a[1] || compareKeys(a[0], b[0]))
      .map(([key, score]) => {
        const snippet = textHits.get(key)?.snippet;
        return {
          key,
          version: versions.get(key) ?? 0,
          score,
          ...(snippet === undefined ? {} : { snippet }),
        };
      });
  }
  const progress = answers.map((answer) => answer.progress);
  return jsonResponse(200, {
    mode: request.mode,
    results: results.slice(0, request.limit).map((result) => ({
      key: result.key,
      version: result.version,
      score: result.score,
      ...(result.snippet === undefined ? {} : { snippet: result.snippet }),
    })),
    // Each counts only keys in the scope (search-index.ts
    // `searchProgressIn`): nothing here tells of other keys' writes.
    index: {
      // Change records of these keys the index has not read yet.
      lagRecords: progress.reduce((sum, item) => sum + item.lagRecords, 0),
      // Indexed prefixes overlapping the scope being derived again.
      rebuilding: progress.reduce((sum, item) => sum + item.rebuilding, 0),
      // These keys' vectors not made (or deleted) yet.
      vectorQueue: progress.reduce((sum, item) => sum + item.vectorQueue, 0),
      shards: answers.length,
    },
  });
}

/** Handles /search. */
export function handleSearch(
  ctx: RequestContext,
): Promise<Response> | Response {
  return dispatch(ctx, { POST: () => search(ctx) });
}
