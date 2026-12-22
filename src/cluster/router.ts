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

import { DomainError, type Result } from "../core/errors";
import { errorFields, log } from "../core/log";
import { SLOT_COUNT } from "../slots/partition";
import type { SlotRestriction } from "../slots/ownership";
import { directoryStub, shardStub, type ShardStub } from "./residency";
import { backoffDelayMs, DEFAULT_RETRY_POLICY, withRetry } from "../core/retry";
import {
  ownerOfKey,
  ownerOfSlot,
  parseShardMap,
  placedOwner,
  prefixesNest,
  requireWholeSlotParts,
  SHARD_MAP_KV_KEY,
  slotPartOf,
  splitsSlotParts,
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
 * A stale copy is cheap: shards check ownership on every call, so the first
 * request that reaches a moved slot is bounced, fetches the authoritative
 * map once for the whole isolate, and continues. Reading the hint, on the
 * other hand, is a KV read on the request path, slow in a quiet location.
 */
export const MAP_CACHE_TTL_MS = 5 * 60_000;

/**
 * How long KV's edge keeps the hint, in seconds. Stale hints are harmless
 * for the same reason; the default (60 s) is shorter than an isolate's
 * copy lives, so a quiet location would read KV centrally every time.
 */
const HINT_KV_CACHE_TTL_SECONDS = 300;

/**
 * How many times one request is routed before giving up. The first attempt
 * uses the cached map; every later attempt uses the authoritative one.
 */
export const MAX_ROUTING_ATTEMPTS = 4;

/**
 * How many times one call waits for a key a multi-slot transaction is
 * committing (`key_locked`), with growing pauses: up to a few seconds in
 * all, comfortably more than a healthy two-phase commit takes.
 */
export const MAX_LOCK_WAITS = 7;

/** The production map source: KV for the hint, the Directory for the truth. */
export function mapSourceFor(env: Cloudflare.Env): MapSource {
  return {
    async readHint() {
      return parseShardMap(
        await env.SHARD_MAP.get(SHARD_MAP_KV_KEY, {
          type: "json",
          cacheTtl: HINT_KV_CACHE_TTL_SECONDS,
        }),
      );
    },
    readAuthoritative() {
      // Reading the map is idempotent, so it may be retried.
      return withRetry(() => directoryStub(env).getMap());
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

/** Whether this isolate's copy of the map is young enough to use. */
function cacheIsFresh(): boolean {
  // Date.now() is used for cache expiry only, never for ordering.
  return cached !== null && Date.now() - cached.loadedAt < MAP_CACHE_TTL_MS;
}

/**
 * The map version last read from the Directory, and when: a refusal of
 * keys a placement splits (requireWholeParts) is made on a map so
 * confirmed, not on a cached one that may predate the placement's
 * removal. The clock only throttles those reads.
 */
let confirmed: { version: number; at: number } | null = null;

/**
 * How long a map read from the Directory counts as confirmed for a
 * refusal: a client sending refused requests in a loop costs one
 * Directory read per isolate this often at most.
 */
const CONFIRMED_FOR_MS = 5_000;

/** Remembers a map read from the Directory, as confirmed now. */
function rememberAuthoritative(map: ShardMap): ShardMap {
  confirmed = { version: map.version, at: Date.now() };
  return remember(map);
}

/**
 * Refuses (`keys_not_colocated`) keys a placement's prefix splits within
 * one slot, by `map`. Nothing more on the way through; only on the way to
 * a refusal, if `map` is not one just read from the Directory, the
 * Directory's map decides (the placement may have been removed since the
 * isolate cached `map`), and that map is returned for routing.
 */
async function requireWholePartsOf(
  map: ShardMap,
  keys: readonly string[],
  readAuthoritative: () => Promise<ShardMap>,
): Promise<ShardMap> {
  if (!splitsSlotParts(map, keys)) {
    return map;
  }
  const recent =
    confirmed !== null &&
    confirmed.version === map.version &&
    Date.now() - confirmed.at < CONFIRMED_FOR_MS;
  const decisive = recent
    ? map
    : rememberAuthoritative(await readAuthoritative());
  requireWholeSlotParts(decisive, keys);
  return decisive;
}

/**
 * The commit-side check of keys a placement splits (shard-map.ts
 * requireWholeSlotParts), on the routing map, confirmed with the
 * Directory before it refuses.
 * @throws DomainError `keys_not_colocated`.
 */
export async function requireWholeParts(
  env: Cloudflare.Env,
  keys: readonly string[],
): Promise<void> {
  const source = mapSourceFor(env);
  const read = (): Promise<ShardMap> => sharedAuthoritativeRead(source);
  await requireWholePartsOf(await hintedMap(source, read), keys, read);
}

/** Returns the best map available without asking the Directory if possible. */
async function hintedMap(
  source: MapSource,
  readAuthoritative: () => Promise<ShardMap>,
): Promise<ShardMap> {
  if (cached !== null && cacheIsFresh()) {
    return cached.map;
  }
  return remember(
    (await readHintSafely(source)) ?? (await readAuthoritative()),
  );
}

/**
 * Starts loading the shard map into this isolate's cache if its copy has
 * expired, without making the request wait. The Worker calls this as soon
 * as it knows a request will need the map, so that the KV read overlaps
 * the rest of the request's work (the cache lookup, say) instead of
 * following it. Kept alive with `waitUntil`; never fails (routing reports
 * errors itself).
 *
 * Nothing is shared between requests: a promise left behind by a request
 * that has ended can never settle, and anything awaiting it would hang.
 */
export function warmShardMap(
  env: Cloudflare.Env,
  waitUntil: (work: Promise<unknown>) => void,
): void {
  if (cacheIsFresh()) {
    return;
  }
  const source = mapSourceFor(env);
  waitUntil(
    readHintSafely(source).then(
      (hint) => (hint === null ? undefined : remember(hint)),
      () => undefined,
    ),
  );
}

/**
 * How long a request waits on a Directory read that another request
 * started before it starts its own. A read normally takes milliseconds.
 */
export const SHARED_READ_WAIT_MS = 2_000;

/**
 * The Directory read in flight in this isolate, shared by every request
 * that needs one at the same moment. The Directory is a single Durable
 * Object; after a slot moves, every request that hits the old owner needs
 * the new map, and without this each of them would ask separately.
 *
 * Sharing breaks the rule above (nothing shared between requests): if the
 * request that started the read is cancelled, its promise may never
 * settle. So a request waits on someone else's read for at most
 * SHARED_READ_WAIT_MS, then reads for itself, and a read older than that
 * is no longer joined at all.
 */
let authoritativeInFlight: {
  readonly promise: Promise<ShardMap>;
  readonly startedAt: number;
} | null = null;

/** Exported for tests. */
export function sharedAuthoritativeRead(
  source: MapSource,
  waitMs = SHARED_READ_WAIT_MS,
): Promise<ShardMap> {
  const now = Date.now();
  const joined = authoritativeInFlight;
  if (joined === null || now - joined.startedAt >= waitMs) {
    const entry = { promise: source.readAuthoritative(), startedAt: now };
    authoritativeInFlight = entry;
    entry.promise
      .finally(() => {
        if (authoritativeInFlight === entry) {
          authoritativeInFlight = null;
        }
      })
      .catch(() => undefined);
    return entry.promise;
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let startedOwn = false;
  const runOwn = (
    resolve: (map: ShardMap) => void,
    reject: (reason: unknown) => void,
  ) => {
    if (startedOwn) {
      return;
    }
    startedOwn = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    source.readAuthoritative().then(resolve).catch(reject);
  };
  return new Promise<ShardMap>((resolve, reject) => {
    // Note: the cluster simulation (test/sim/world.ts) fires a timer of
    // two seconds or less without waiting for it, but not while a call is
    // at work, so there the joined read answers first.
    timer = setTimeout(
      () => runOwn(resolve, reject),
      Math.max(0, waitMs - (now - joined.startedAt)),
    );
    joined.promise
      .then((map) => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(map);
      })
      .catch(() => runOwn(resolve, reject));
  });
}

/** Forgets a shared Directory read. For tests. */
export function clearSharedRead(): void {
  authoritativeInFlight = null;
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
  const owners = new Set(keys.map((key) => ownerOfKey(map, key)));
  const [owner, ...others] = owners;
  return owner === undefined || others.length > 0 ? null : owner;
}

/** Options for {@link callOwner}; the defaults are right outside tests. */
export interface RoutingOptions {
  readonly source?: MapSource;
  /**
   * The keys the call reads or writes together, when more than those it
   * routes by (a commit routed by one of its keys): checked against each
   * map it routes with, so a placement's prefix splitting one slot's keys
   * is refused (`keys_not_colocated`) by the map that knows it, never
   * sent round again after the shard's `stale_map` (shard-map.ts
   * requireWholeSlotParts). A batch's keys are not: it reads each part
   * of a slot on its own.
   */
  readonly together?: readonly string[];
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
  call: (shard: ShardStub) => Promise<Result<T>>,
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
  // Pauses for a key a transaction holds, during THIS call.
  let lockWaits = 0;
  for (let attempt = 1; attempt <= MAX_ROUTING_ATTEMPTS; attempt++) {
    if (options.together !== undefined) {
      // semguard: -typescript/no-await-in-loop -- reads the Directory only on the way to a refusal, once per attempt at most
      map = await requireWholePartsOf(map, options.together, readAuthoritative);
    }
    const shardName = sharedOwner(map, keys);
    if (shardName === null) {
      return NOT_COLOCATED;
    }
    // semguard: -typescript/no-await-in-loop -- routing attempts are sequential: each uses the map the previous attempt refreshed
    const result = await withRetry(() => call(shardStub(env, shardName)));
    if (result.ok) {
      return result.value;
    }
    if (result.error.code === "key_locked") {
      // A multi-slot transaction holds the key for a moment. The refused
      // call changed nothing, so it is simply sent again after a pause.
      // Waits have their own budget: they are not routing failures.
      lockWaits += 1;
      if (lockWaits > MAX_LOCK_WAITS) {
        throw new DomainError(result.error.code, result.error.reason);
      }
      // semguard: -typescript/no-await-in-loop -- retries wait between attempts while a transaction holds the key
      await sleep(backoffDelayMs(lockWaits, DEFAULT_RETRY_POLICY));
      attempt -= 1;
      continue;
    }
    if (result.error.code === "slot_migrating") {
      // The slot is frozen while it moves. Wait, then ask the Directory
      // if this map did not come from it. If it did, ask once more, before
      // the last attempt only: the move may have committed meanwhile and the
      // slot be served by its new owner, but asking on every attempt would
      // flood the single Directory while a large slot is copied.
      if (attempt === MAX_ROUTING_ATTEMPTS) {
        // The last attempt: nothing follows the wait.
        break;
      }
      // semguard: -typescript/no-await-in-loop -- retries wait between attempts while the slot moves
      await sleep(backoffDelayMs(attempt, DEFAULT_RETRY_POLICY));
      const lastChance = attempt === MAX_ROUTING_ATTEMPTS - 1;
      if (freshReads >= 2 || (freshReads === 1 && !lastChance)) {
        continue;
      }
    } else if (result.error.code !== "stale_map") {
      throw new DomainError(result.error.code, result.error.reason);
    }
    if (attempt < MAX_ROUTING_ATTEMPTS) {
      // semguard: -typescript/no-await-in-loop -- the map is read again only after the previous attempt found it stale
      map = rememberAuthoritative(await readAuthoritative());
      freshReads += 1;
    }
  }
  throw new DomainError(
    "unavailable",
    "the data is being moved between shards; retry shortly",
  );
}

/**
 * The best map at hand: the isolate's, the KV hint, or the Directory's,
 * as routing reads it (no read more when the isolate's is fresh). Only
 * for planning: a call routed with it checks ownership again.
 */
export async function routingMap(env: Cloudflare.Env): Promise<ShardMap> {
  const source = mapSourceFor(env);
  return hintedMap(source, () => sharedAuthoritativeRead(source));
}

/**
 * Splits keys by the part of a slot they are in (shard-map.ts
 * slotPartOf), by `map`, in the order each part is first seen. With no
 * placement, by slot.
 */
export function bySlotPart(map: ShardMap, keys: readonly string[]): string[][] {
  const groups = new Map<string, string[]>();
  for (const key of keys) {
    const part = slotPartOf(map, key);
    const group = groups.get(part);
    if (group === undefined) {
      groups.set(part, [key]);
    } else {
      group.push(key);
    }
  }
  return [...groups.values()];
}

/**
 * Calls an IDEMPOTENT read once per part of a slot that `keys` are in
 * (one call per slot with no placement), each routed by its keys: what a
 * read of keys of one slot at one snapshot needs, as each part has its
 * own holder and sequence. A part found split by a fresher map (a
 * placement the first did not know) is split again.
 * @returns each part's keys and what its call answered.
 */
export async function callEachSlotPart<T>(
  env: Cloudflare.Env,
  keys: readonly string[],
  call: (shard: ShardStub, keys: readonly string[]) => Promise<Result<T>>,
  again = true,
): Promise<{ keys: readonly string[]; value: T }[]> {
  const groups = bySlotPart(await routingMap(env), keys);
  const answers = await Promise.all(
    groups.map(async (group) => {
      const [first] = group;
      if (first === undefined) {
        return [];
      }
      try {
        const value = await callOwner(
          env,
          [first],
          (shard) => call(shard, group),
          { together: group },
        );
        return [{ keys: group, value }];
      } catch (error) {
        if (
          again &&
          error instanceof DomainError &&
          error.code === "keys_not_colocated"
        ) {
          return callEachSlotPart(env, group, call, false);
        }
        throw error;
      }
    }),
  );
  return answers.flat();
}

/**
 * Groups keys by the shard that owns them according to the best map at
 * hand, for spreading a batch over as few calls as possible. Only a plan:
 * each group is then sent with {@link callSharedOwner}, which checks
 * ownership again, so a stale map costs a retry, never a wrong answer.
 */
export async function groupByOwner(
  env: Cloudflare.Env,
  keys: readonly string[],
): Promise<string[][]> {
  const source = mapSourceFor(env);
  const map = await hintedMap(source, () => sharedAuthoritativeRead(source));
  const groups = new Map<string, string[]>();
  for (const key of keys) {
    const owner = ownerOfKey(map, key);
    const group = groups.get(owner);
    if (group === undefined) {
      groups.set(owner, [key]);
    } else {
      group.push(key);
    }
  }
  return [...groups.values()];
}

/**
 * Calls an IDEMPOTENT method on the shard that owns `key` and unwraps its
 * Result. See {@link callSharedOwner} for retries and errors.
 */
export async function callOwner<T>(
  env: Cloudflare.Env,
  keys: readonly [string],
  call: (shard: ShardStub) => Promise<Result<T>>,
  options: RoutingOptions = {},
): Promise<T> {
  const value = await callSharedOwner(env, keys, call, options);
  if (value === NOT_COLOCATED) {
    // Unreachable: one key always has exactly one owner.
    throw new Error("a single key cannot span shards");
  }
  return value;
}

/** What a shard's answer to {@link callEveryShard} must say. */
export interface ServedSlots {
  /** The slots the shard serves reads for, when it answered. */
  readonly servedSlots: readonly number[];
  /**
   * The placement restrictions of those slots (slots/ownership.ts);
   * absent when there are none, and from a shard that predates them.
   */
  readonly restrictions?: readonly SlotRestriction[];
}

/** One shard's answer to a call of {@link callEveryShard}, retried. */
function askShard<T>(
  env: Cloudflare.Env,
  owner: string,
  call: (shard: ShardStub) => Promise<Result<T>>,
): Promise<Result<T>> {
  return withRetry(() => call(shardStub(env, owner)));
}

/**
 * One part of the data a read spanning shards must cover: a slot's keys
 * outside every placement (`placement` null), or a slot's keys under one
 * placement's prefix.
 */
interface ReadUnit {
  readonly slot: number;
  readonly placement: { readonly id: number; readonly prefix: string } | null;
}

/**
 * The units a read of the keys under `prefixes` covers in `slots`. A
 * prefix under a placement needs only that placement's units: such a read
 * never asks the shards of the rest. With no placement in the map, one
 * unit per slot, as before placements.
 */
function readUnits(
  map: ShardMap,
  slots: readonly number[],
  prefixes: readonly string[] | null,
): ReadUnit[] {
  const placements = map.placements ?? [];
  const relevant = placements.filter(
    (placement) =>
      prefixes === null ||
      prefixes.some((prefix) => prefixesNest(placement.prefix, prefix)),
  );
  const onlyPlaced =
    prefixes !== null &&
    prefixes.length > 0 &&
    prefixes.every((prefix) =>
      placements.some((placement) => prefix.startsWith(placement.prefix)),
    );
  const units: ReadUnit[] = [];
  for (const slot of slots) {
    if (!onlyPlaced) {
      units.push({ slot, placement: null });
    }
    for (const placement of relevant) {
      units.push({
        slot,
        placement: { id: placement.id, prefix: placement.prefix },
      });
    }
  }
  return units;
}

/** The shard `map` sends a unit to. */
function ownerOfUnit(map: ShardMap, unit: ReadUnit): string {
  if (unit.placement !== null) {
    const id = unit.placement.id;
    const placement = map.placements?.find((entry) => entry.id === id);
    const placed =
      placement === undefined ? null : placedOwner(placement, unit.slot);
    if (placed !== null) {
      return placed;
    }
  }
  return ownerOfSlot(map, unit.slot);
}

/** An answer's served slots and restrictions, by slot: built once each. */
interface AnswerIndex {
  readonly served: ReadonlySet<number>;
  readonly restrictionsBySlot: ReadonlyMap<number, readonly SlotRestriction[]>;
}

const answerIndexes = new WeakMap<ServedSlots, AnswerIndex>();

/**
 * The lookups `covers` makes of one answer, which it makes for every unit
 * (as many as there are slots): a set and a map, rather than a scan of
 * the answer's lists each time.
 */
function indexOfAnswer(answer: ServedSlots): AnswerIndex {
  const known = answerIndexes.get(answer);
  if (known !== undefined) return known;
  const restrictionsBySlot = new Map<number, SlotRestriction[]>();
  for (const restriction of answer.restrictions ?? []) {
    const list = restrictionsBySlot.get(restriction.slot);
    if (list === undefined) {
      restrictionsBySlot.set(restriction.slot, [restriction]);
    } else {
      list.push(restriction);
    }
  }
  const index = { served: new Set(answer.servedSlots), restrictionsBySlot };
  answerIndexes.set(answer, index);
  return index;
}

/**
 * Whether an answer covers a unit, by what the shard says of itself (not
 * by the map, which may be stale): it serves the slot, and either holds
 * all of it, or holds only the unit's placement, or has not given that
 * placement's keys up (a slot carved for a placement still serves them
 * until the carve is released). A slot's keys outside placements are not
 * covered by a shard that gave up keys the read wants to a placement the
 * map does not know: the map is older than the placement, and the read
 * must learn of it to ask its shards.
 */
function covers(
  answer: ServedSlots,
  unit: ReadUnit,
  map: ShardMap,
  prefixes: readonly string[] | null,
): boolean {
  const { served, restrictionsBySlot } = indexOfAnswer(answer);
  if (!served.has(unit.slot)) {
    return false;
  }
  const restrictions = restrictionsBySlot.get(unit.slot) ?? [];
  const only = restrictions.find((restriction) => restriction.kind === "only");
  if (unit.placement === null) {
    return (
      only === undefined &&
      !restrictions.some(
        (restriction) =>
          restriction.kind === "carved" &&
          restriction.state === "released" &&
          (prefixes === null ||
            prefixes.some((prefix) =>
              prefixesNest(prefix, restriction.prefix),
            )) &&
          !(map.placements ?? []).some(
            (placement) => placement.prefix === restriction.prefix,
          ),
      )
    );
  }
  if (only !== undefined) {
    return only.prefix === unit.placement.prefix;
  }
  const prefix = unit.placement.prefix;
  return !restrictions.some(
    (restriction) =>
      restriction.kind === "carved" &&
      restriction.prefix === prefix &&
      restriction.state === "released",
  );
}

/**
 * Calls an IDEMPOTENT read on every shard that holds keys under
 * `prefixes` (every key when null) in one of `slots` (every slot when
 * null), in parallel, and unwraps their Results: for a read that spans
 * shards, such as a search. Each answer names the slots its shard serves
 * (and, for slots it serves in part, how: placements); a part no answer
 * covered (the map was stale: a slot moved meanwhile) has its owner asked
 * after reading the Directory's map, once. A read whose prefixes are all
 * under placements asks only the placements' shards (THREAT-MODEL.md,
 * I61).
 *
 * @throws DomainError for a shard's domain failure; `unavailable` when a
 *   slot was still not served (a move in progress).
 */
export async function callEveryShard<T extends ServedSlots>(
  env: Cloudflare.Env,
  slots: readonly number[] | null,
  call: (shard: ShardStub) => Promise<Result<T>>,
  prefixes: readonly string[] | null = null,
): Promise<T[]> {
  const source = mapSourceFor(env);
  const slotList =
    slots ?? Array.from({ length: SLOT_COUNT }, (_, slot) => slot);
  const asked = new Set<string>();
  const answers: T[] = [];
  let wanted: ReadUnit[] = [];
  let known: ShardMap | null = null;
  const covered = (unit: ReadUnit): boolean => {
    const map = known;
    return (
      map !== null &&
      answers.some((answer) => covers(answer, unit, map, prefixes))
    );
  };
  const uncovered = (): ReadUnit[] => wanted.filter((unit) => !covered(unit));
  const ask = async (map: ShardMap): Promise<void> => {
    known = map;
    wanted = readUnits(map, slotList, prefixes);
    const owners = new Set(
      uncovered()
        .map((unit) => ownerOfUnit(map, unit))
        .filter((owner) => !asked.has(owner)),
    );
    const results = await Promise.all(
      [...owners].map(async (owner) => {
        asked.add(owner);
        const result = await askShard(env, owner, call);
        if (!result.ok) {
          throw new DomainError(result.error.code, result.error.reason);
        }
        return result.value;
      }),
    );
    answers.push(...results);
  };
  await ask(await hintedMap(source, () => sharedAuthoritativeRead(source)));
  if (uncovered().length > 0) {
    await ask(remember(await sharedAuthoritativeRead(source)));
    if (uncovered().length > 0) {
      throw new DomainError(
        "unavailable",
        "the data is being moved between shards; retry shortly",
      );
    }
  }
  return answers;
}
