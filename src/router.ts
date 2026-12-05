/**
 * Worker-side routing: find the shard that owns a key and call it.
 *
 * The Worker's knowledge of the shard map is always possibly stale. It has
 * three sources, from fastest and least trustworthy to slowest and
 * authoritative:
 *
 *   1. a copy in this isolate's memory, kept for a short time;
 *   2. the copy in Workers KV, which is eventually consistent and can lag
 *      the truth by a minute or more;
 *   3. the Directory Durable Object, which is always right.
 *
 * Routing with a stale map is safe because the shard has the final word: it
 * rejects a request for a slot it does not own with a typed error. The
 * Worker then fetches the map from the Directory and tries again, a bounded
 * number of times.
 */

import { DIRECTORY_NAME } from "./directory";
import { DomainError, type Result } from "./errors";
import { errorFields, log } from "./log";
import { slotOf } from "./partition";
import { backoffDelayMs, DEFAULT_RETRY_POLICY, withRetry } from "./retry";
import type { Shard } from "./shard";
import {
  ownerOfSlot,
  parseShardMap,
  SHARD_MAP_KV_KEY,
  type ShardMap,
} from "./shard-map";

/** Where shard maps come from. Injectable so tests can serve stale maps. */
export interface MapSource {
  /** A fast, possibly stale copy, or null when there is none. */
  readHint(): Promise<ShardMap | null>;
  /** The current map, straight from the Directory. */
  readAuthoritative(): Promise<ShardMap>;
}

/**
 * How long an isolate trusts its in-memory copy before re-reading the hint.
 * Short, because the cost of a stale copy is an extra round trip per
 * request that hits a moved slot.
 */
export const MAP_CACHE_TTL_MS = 30_000;

/**
 * How many times one request is routed before giving up. The first attempt
 * uses the cached map; every later attempt uses the authoritative one.
 */
export const MAX_ROUTING_ATTEMPTS = 4;

/** The production map source: KV for the hint, the Directory for the truth. */
export function mapSourceFor(env: Cloudflare.Env): MapSource {
  return {
    async readHint() {
      return parseShardMap(await env.SHARD_MAP.get(SHARD_MAP_KV_KEY, "json"));
    },
    readAuthoritative() {
      // Reading the map is idempotent, so it may be retried.
      return withRetry(() => env.DIRECTORY.getByName(DIRECTORY_NAME).getMap());
    },
  };
}

/**
 * The isolate-wide map cache. Module state is shared by all requests the
 * isolate handles, and lost whenever the isolate is recycled, which is fine:
 * it is only a cache.
 */
let cached: { map: ShardMap; loadedAt: number } | null = null;

/** Forgets the cached map. For tests that simulate a cold isolate. */
export function clearMapCache(): void {
  cached = null;
}

/**
 * Stores a map in the cache unless a newer one is already there. Versions
 * only move forward, so an old hint can never replace fresher knowledge.
 */
function remember(map: ShardMap): ShardMap {
  if (cached === null || map.version >= cached.map.version) {
    cached = { map, loadedAt: Date.now() };
  } else {
    // What we hold is still the newest known: keep it for another TTL
    // instead of reading the (older) source again on every request.
    cached.loadedAt = Date.now();
  }
  return cached.map;
}

/** Returns the best map available without asking the Directory if possible. */
/**
 * Reads the hint, treating a failure like a missing hint. The hint only
 * saves a Directory call; a KV error must never fail the request it was
 * meant to speed up.
 */
async function readHintSafely(source: MapSource): Promise<ShardMap | null> {
  try {
    return await source.readHint();
  } catch (error) {
    log("warn", "shard map hint unavailable; asking the Directory", {
      ...errorFields(error),
    });
    return null;
  }
}

/** Returns the best map available without asking the Directory if possible. */
async function hintedMap(
  source: MapSource,
  readAuthoritative: () => Promise<ShardMap>,
): Promise<ShardMap> {
  // Date.now() is used for cache expiry only, never for ordering.
  if (cached !== null && Date.now() - cached.loadedAt < MAP_CACHE_TTL_MS) {
    return cached.map;
  }
  const hint = await readHintSafely(source);
  return remember(hint ?? (await readAuthoritative()));
}

/**
 * The Directory read in flight in this isolate, shared by every request
 * that needs one at the same moment. The Directory is a single Durable
 * Object; after a slot moves, every request that hits the old owner needs
 * the new map, and without this each of them would ask separately.
 */
let authoritativeInFlight: Promise<ShardMap> | null = null;

function sharedAuthoritativeRead(source: MapSource): Promise<ShardMap> {
  authoritativeInFlight ??= source.readAuthoritative().finally(() => {
    authoritativeInFlight = null;
  });
  return authoritativeInFlight;
}

/**
 * Returned by {@link callSharedOwner} when the keys do not all live on one
 * shard, so no single shard can serve the request.
 */
export const NOT_COLOCATED = Symbol("not colocated");

/**
 * Returns the one shard that owns all of `keys` according to `map`, or null
 * when they are spread over several shards.
 */
function sharedOwner(map: ShardMap, keys: readonly string[]): string | null {
  const owners = new Set(keys.map((key) => ownerOfSlot(map, slotOf(key))));
  const [owner, ...others] = owners;
  return owner === undefined || others.length > 0 ? null : owner;
}

/** Options for {@link callOwner}; the defaults are right outside tests. */
export interface RoutingOptions {
  readonly source?: MapSource;
  /** Waits between attempts while a slot is mid-move. */
  readonly sleep?: (delayMs: number) => Promise<void>;
}

/**
 * Calls an IDEMPOTENT method on the shard that owns ALL of `keys`, and
 * unwraps its Result. Returns {@link NOT_COLOCATED} without calling
 * anything when the keys live on different shards.
 *
 * `call` gets a brand-new stub on every attempt (a stub may be broken after
 * an exception). Infrastructure failures go through the shared retry policy.
 * Routing failures are handled here:
 *
 *  - `stale_map`: the shard does not own the slot. Fetch the authoritative
 *    map and try again at once.
 *  - `slot_migrating`: the slot is frozen while it moves. Back off, then try
 *    again with the authoritative map, read again once before the last
 *    attempt (the move may have finished in the meantime).
 *
 * @throws DomainError for domain failures; `unavailable` (a 503) when the
 *   slot was still not reachable after {@link MAX_ROUTING_ATTEMPTS}.
 * @throws OverloadedError, RetriesExhaustedError for infrastructure faults.
 */
export async function callSharedOwner<T>(
  env: Cloudflare.Env,
  keys: readonly string[],
  call: (shard: DurableObjectStub<Shard>) => Promise<Result<T>>,
  options: RoutingOptions = {},
): Promise<T | typeof NOT_COLOCATED> {
  const source = options.source ?? mapSourceFor(env);
  const sleep = options.sleep ?? DEFAULT_RETRY_POLICY.sleep;
  // Coalescing applies to the production source only: an injected test
  // source must see exactly the reads its test makes.
  const readAuthoritative = (): Promise<ShardMap> =>
    options.source === undefined
      ? sharedAuthoritativeRead(source)
      : source.readAuthoritative();

  let map = await hintedMap(source, readAuthoritative);
  // Authoritative reads made during THIS call.
  let freshReads = 0;
  for (let attempt = 1; attempt <= MAX_ROUTING_ATTEMPTS; attempt++) {
    const shardName = sharedOwner(map, keys);
    if (shardName === null) {
      return NOT_COLOCATED;
    }
    const result = await withRetry(() => call(env.SHARD.getByName(shardName)));
    if (result.ok) {
      return result.value;
    }
    if (result.error.code === "slot_migrating") {
      // The slot is frozen while it moves. Wait, then ask the Directory
      // if this map did not come from it. If it did, ask once more, before
      // the last attempt only: the move may have committed meanwhile and the
      // slot be served by its new owner, but asking on every attempt would
      // flood the single Directory while a large slot is copied.
      await sleep(backoffDelayMs(attempt, DEFAULT_RETRY_POLICY));
      const lastChance = attempt === MAX_ROUTING_ATTEMPTS - 1;
      if (freshReads >= 2 || (freshReads === 1 && !lastChance)) {
        continue;
      }
    } else if (result.error.code !== "stale_map") {
      throw new DomainError(result.error.code, result.error.reason);
    }
    if (attempt < MAX_ROUTING_ATTEMPTS) {
      map = remember(await readAuthoritative());
      freshReads += 1;
    }
  }
  throw new DomainError(
    "unavailable",
    "the data is being moved between shards; retry shortly",
  );
}

/**
 * Calls an IDEMPOTENT method on the shard that owns `key` and unwraps its
 * Result. See {@link callSharedOwner} for retries and errors.
 */
export async function callOwner<T>(
  env: Cloudflare.Env,
  keys: readonly [string],
  call: (shard: DurableObjectStub<Shard>) => Promise<Result<T>>,
  options: RoutingOptions = {},
): Promise<T> {
  const value = await callSharedOwner(env, keys, call, options);
  if (value === NOT_COLOCATED) {
    // Unreachable: one key always has exactly one owner.
    throw new Error("a single key cannot span shards");
  }
  return value;
}
