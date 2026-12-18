/**
 * The cached read path for key-value values.
 *
 * The Cache API has two properties that shape everything here:
 *  - it is local to one data center, and `cache.delete` only reaches that
 *    one, so there is no way to invalidate an entry everywhere;
 *  - `cache.put` may store nothing at all, without saying so.
 *
 * So nothing is ever stored that would need invalidating, and nothing ever
 * depends on an entry being there:
 *
 *  - VALUE entries are keyed by (key, version). A version of a key never
 *    changes, so such an entry can never be wrong, only absent.
 *  - POINTER entries say "key K was at version V as of snapshot S". They
 *    can be out of date, so by default they are only a hint: the shard is
 *    asked "is K still at V?" in one small round trip. If yes, it answers
 *    with the SHA-256 of the value, the cached copy is checked against it,
 *    and the value never has to leave the Durable Object. The answer is
 *    exactly as fresh as an uncached read, and a cached entry that does
 *    not match (planted by another Worker on the zone, say) is ignored.
 *
 * A client may opt in to skipping even that round trip by sending
 * `Cache-Control: max-stale=<seconds>`: it then accepts a pointer up to
 * that old. Read-your-writes still holds if it also sends the snapshot
 * number its own last write returned: a pointer older than that snapshot
 * is not used. Such a read trusts the cache entries without the shard's
 * digest, so it relies on no other Worker on the zone writing to this
 * deployment's cache namespace (THREAT-MODEL.md, W5).
 *
 * Ledger balances never go through this module. They are always read from
 * the shard that owns the account.
 */

import { digestsEqual, sha256Hex } from "../core/digest";
import type { KvItem } from "./kv";
import { errorNameFields, log } from "../core/log";

/** The small part of the Cache API this module uses. Injectable for tests. */
export interface CacheStore {
  match(url: string): Promise<Response | undefined>;
  put(url: string, response: Response): Promise<void>;
}

/** What the shard reports for a "latest" read. */
export interface LatestRead {
  readonly item: KvItem;
  /** The slot sequence the read was served at. */
  readonly snapshot: number;
  /**
   * True when the key is still at the version the caller said it knows; the
   * value is then omitted (null) to save sending it.
   */
  readonly unchanged: boolean;
  /**
   * With `unchanged`: the SHA-256 (hex) of the current value, which the
   * Worker checks its cached copy against before serving it. The Cache API
   * is shared by every Worker on the zone, so a cached entry is only
   * trusted once it matches what the shard holds.
   */
  readonly digest?: string | null;
}

/** How a read was served. Logged and returned in `x-stratadb-cache`. */
export type CacheStatus =
  /** Value from cache after the shard confirmed its version. */
  | "hit"
  /** Value fetched from the shard. */
  | "miss"
  /** Served from cache without asking the shard, as the client allowed. */
  | "stale"
  /** The cache is switched off. */
  | "bypass";

/** The outcome of a read through the cache. */
export interface CachedRead {
  readonly item: KvItem;
  readonly snapshot: number;
  readonly cache: CacheStatus;
}

/** What a read needs from its surroundings. */
export interface ReadDeps {
  readonly store: CacheStore;
  /** Asks the shard for the latest value, unless still at `knownVersion`. */
  readonly loadLatest: (knownVersion: number | null) => Promise<LatestRead>;
  /** Scheme and host for cache keys; separates deployments from each other. */
  readonly origin: string;
  /** Current time in milliseconds. Injectable: used for pointer age only. */
  readonly now: () => number;
  /**
   * Keeps work alive after the response has been sent (the Worker's
   * `waitUntil`). Cache writes go here: the reader does not need them, and
   * a slow or failing cache must never delay or fail a read.
   */
  readonly background: (work: Promise<unknown>) => void;
}

/** What the client asked for. */
export interface ReadOptions {
  /** Staleness the client accepts, in milliseconds. Zero: always confirm. */
  readonly maxStaleMs: number;
  /** A stale answer must be at least this recent (read-your-writes). */
  readonly minSnapshot: number;
  /** How long a pointer entry may live in the cache, in seconds. */
  readonly pointerTtlSeconds: number;
}

/**
 * How long an immutable value entry is kept, in seconds. It can never be
 * wrong, so this only bounds how long unused entries occupy the cache.
 */
export const VALUE_TTL_SECONDS = 3_600;

/**
 * A pointer older than this is rewritten after a confirmed read, so that
 * stale-tolerant readers find a recent one. Bounds cache writes to one per
 * key per interval instead of one per read.
 */
export const POINTER_REFRESH_MS = 5_000;

/**
 * A value at most this long (in UTF-16 code units, as `size` counts it) is
 * fetched from the shard with its version check rather than looked up in
 * the cache first: one Cache API call fewer for the cost of sending a
 * small value over RPC. A larger one is still looked up, so that the shard
 * can withhold it.
 */
export const SMALL_VALUE_CHARS = 1_024;

/**
 * Bumped if the entry formats ever change incompatibly, so old entries are
 * ignored. Adding an optional field (`size`) is compatible both ways: an
 * older reader ignores it, and this one reads an entry without it as
 * before.
 */
const CACHE_FORMAT = "v1";

/** The Cache API of the data center the Worker is running in. */
export function defaultCacheStore(): CacheStore {
  return {
    match: (url) => caches.default.match(url),
    put: (url, response) => caches.default.put(url, response),
  };
}

interface Pointer {
  /** The key's version, or null when the key did not exist. */
  readonly version: number | null;
  readonly snapshot: number;
  readonly storedAt: number;
  /** When that version expires; null (or absent, in older entries) never. */
  readonly expiresAt?: number | null;
  /**
   * The value's length in UTF-16 code units; null (or absent, in older
   * entries) when not known: a large value in R2, or no value.
   */
  readonly size?: number | null;
}

function pointerUrl(origin: string, key: string): string {
  return `${origin}/__cache/${CACHE_FORMAT}/pointer/${encodeURIComponent(key)}`;
}

function valueUrl(origin: string, key: string, version: number): string {
  return `${origin}/__cache/${CACHE_FORMAT}/value/${encodeURIComponent(key)}?version=${version}`;
}

function cacheable(body: string, ttlSeconds: number): Response {
  return new Response(body, {
    headers: { "cache-control": `max-age=${ttlSeconds}` },
  });
}

/**
 * `store.match`, with a failure counted as a miss: the shard is still
 * asked, so a Cache API outage costs latency, not the read. Logged by the
 * platform error's name alone: the Cache API's messages quote the entry's
 * URL, which holds a key [G1].
 */
async function matchEntry(
  deps: ReadDeps,
  url: string,
): Promise<Response | undefined> {
  try {
    return await deps.store.match(url);
  } catch (error) {
    log("warn", "cache read failed; treated as a miss", errorNameFields(error));
    return undefined;
  }
}

/** Reads a pointer entry; anything unexpected counts as "no pointer". */
async function readPointer(
  deps: ReadDeps,
  key: string,
): Promise<Pointer | null> {
  const response = await matchEntry(deps, pointerUrl(deps.origin, key));
  if (response === undefined) {
    return null;
  }
  try {
    const { version, snapshot, storedAt, expiresAt, size } =
      await response.json<Record<string, unknown>>();
    if (
      (version === null || typeof version === "number") &&
      typeof snapshot === "number" &&
      typeof storedAt === "number" &&
      (expiresAt === undefined ||
        expiresAt === null ||
        typeof expiresAt === "number") &&
      (size === undefined || size === null || typeof size === "number")
    ) {
      return {
        version,
        snapshot,
        storedAt,
        expiresAt: expiresAt ?? null,
        size: size ?? null,
      };
    }
  } catch {
    // Not JSON: treat as absent.
  }
  return null;
}

async function readValue(
  deps: ReadDeps,
  key: string,
  version: number,
): Promise<string | null> {
  const response = await matchEntry(deps, valueUrl(deps.origin, key, version));
  if (response === undefined) {
    return null;
  }
  // Not response.text(): that drops a leading byte-order mark, which is
  // part of the stored value.
  let bytes: ArrayBuffer;
  try {
    bytes = await response.arrayBuffer();
  } catch (error) {
    log("warn", "cache read failed; treated as a miss", errorNameFields(error));
    return null;
  }
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(
    bytes,
  );
}

/**
 * Tries to answer from the cache alone. Only when the client allowed a
 * stale answer, the pointer is young enough, and it is not older than the
 * client's own last write.
 */
async function readStale(
  deps: ReadDeps,
  key: string,
  pointer: Pointer | null,
  options: ReadOptions,
): Promise<{ readonly hit: CachedRead | null; readonly valueMissed: boolean }> {
  if (
    pointer === null ||
    options.maxStaleMs <= 0 ||
    deps.now() - pointer.storedAt > options.maxStaleMs ||
    pointer.snapshot < options.minSnapshot
  ) {
    return { hit: null, valueMissed: false };
  }
  const expiresAt = pointer.expiresAt ?? null;
  if (
    pointer.version === null ||
    (expiresAt !== null && expiresAt <= deps.now())
  ) {
    return {
      hit: {
        item: { key, value: null, version: null },
        snapshot: pointer.snapshot,
        cache: "stale",
      },
      valueMissed: false,
    };
  }
  const value = await readValue(deps, key, pointer.version);
  return value === null
    ? { hit: null, valueMissed: true }
    : {
        hit: {
          item: { key, value, version: pointer.version, expiresAt },
          snapshot: pointer.snapshot,
          cache: "stale",
        },
        valueMissed: false,
      };
}

/** Writes one entry in the background, logging instead of failing. */
function putInBackground(
  deps: ReadDeps,
  url: string,
  response: Response,
): void {
  deps.background(
    deps.store.put(url, response).catch((error: unknown) => {
      // By its name: the Cache API's message quotes the URL, a key [G1].
      log("warn", "cache write failed", errorNameFields(error));
    }),
  );
}

/** Whether a pointer says its value is small enough to skip the lookup. */
function smallValue(pointer: Pointer): boolean {
  const size = pointer.size ?? null;
  return size !== null && size <= SMALL_VALUE_CHARS;
}

/**
 * Records what the shard just confirmed, for later readers.
 * `valueMissing`: the value entry was looked up and not found.
 */
function remember(
  deps: ReadDeps,
  key: string,
  latest: LatestRead,
  previous: Pointer | null,
  options: ReadOptions,
  valueMissing: boolean,
): void {
  const { item, snapshot } = latest;
  const now = deps.now();
  const pointerIsFresh =
    previous !== null &&
    previous.version === item.version &&
    snapshot <= previous.snapshot &&
    now - previous.storedAt < POINTER_REFRESH_MS;
  const writePointer = !pointerIsFresh && options.pointerTtlSeconds > 0;
  // A large value's bytes live in R2 and are not copied into the cache;
  // without a value entry, its readers always ask the shard. A small value
  // is sent by the shard on every read (no lookup first), so its entry is
  // written only with its pointer, when its version is new, or when a
  // lookup found it missing: not once per read.
  if (
    !latest.unchanged &&
    item.version !== null &&
    item.value !== null &&
    (item.blob ?? null) === null &&
    (writePointer ||
      valueMissing ||
      previous === null ||
      previous.version !== item.version)
  ) {
    putInBackground(
      deps,
      valueUrl(deps.origin, key, item.version),
      cacheable(item.value, VALUE_TTL_SECONDS),
    );
  }
  if (!writePointer) {
    return;
  }
  // The cache has no compare-and-set, so a slow write can still replace a
  // pointer from a later snapshot. That costs a refresh, not correctness:
  // `storedAt` is when THIS version was confirmed as the latest, so a
  // `max-stale` reader is never served data older than it allowed.
  const pointer: Pointer = {
    version: item.version,
    snapshot,
    storedAt: now,
    expiresAt: item.expiresAt ?? null,
    size:
      item.value !== null && (item.blob ?? null) === null
        ? item.value.length
        : null,
  };
  putInBackground(
    deps,
    pointerUrl(deps.origin, key),
    cacheable(JSON.stringify(pointer), options.pointerTtlSeconds),
  );
}

/**
 * Reads the latest value of a key, using the cache where it is safe to.
 * See the module comment for the guarantees.
 */
export async function readThroughCache(
  deps: ReadDeps,
  key: string,
  options: ReadOptions,
): Promise<CachedRead> {
  const pointer = await readPointer(deps, key);
  const { hit: stale, valueMissed } = await readStale(
    deps,
    key,
    pointer,
    options,
  );
  if (stale !== null) {
    return stale;
  }

  // Only claim to know a version if its value is really in the cache;
  // otherwise the shard would withhold a value this Worker cannot supply.
  // A small value is not looked up: the shard sends it (SMALL_VALUE_CHARS).
  const knownVersion = pointer?.version ?? null;
  const lookUp =
    pointer !== null &&
    knownVersion !== null &&
    !valueMissed &&
    !smallValue(pointer);
  const knownValue = lookUp ? await readValue(deps, key, knownVersion) : null;
  const valueMissing = valueMissed || (lookUp && knownValue === null);
  let latest = await deps.loadLatest(knownValue === null ? null : knownVersion);
  if (latest.unchanged && knownValue !== null) {
    if (await matchesDigest(knownValue, latest.digest ?? null)) {
      remember(deps, key, latest, pointer, options, false);
      return {
        item: { ...latest.item, value: knownValue },
        snapshot: latest.snapshot,
        cache: "hit",
      };
    }
    // The cached copy is not what the shard holds: never serve it. Ask
    // again for the value itself, and overwrite the bad entry with it.
    log("warn", "cache entry does not match the shard; ignored", {});
    latest = await deps.loadLatest(null);
    remember(deps, key, latest, pointer, options, true);
    return { item: latest.item, snapshot: latest.snapshot, cache: "miss" };
  }
  remember(deps, key, latest, pointer, options, valueMissing);
  return { item: latest.item, snapshot: latest.snapshot, cache: "miss" };
}

/** Whether a cached value is the one whose digest the shard reported. */
async function matchesDigest(
  cached: string,
  digest: string | null,
): Promise<boolean> {
  return digest !== null && digestsEqual(await sha256Hex(cached), digest);
}
