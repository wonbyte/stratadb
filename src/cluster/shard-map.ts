/**
 * The shard map: which shard owns each slot, at which version.
 *
 * The Directory Durable Object holds the authoritative map. A copy is
 * published to Workers KV so that Workers everywhere can route without
 * calling the Directory, but KV is eventually consistent, so that copy is
 * only ever a HINT: it can be minutes old. Correctness never depends on it.
 * Each shard durably records the slots it owns and rejects everything else
 * (see slots/ownership.ts), and the Worker then asks the Directory for the truth.
 */

import { DomainError } from "../core/errors";
import { validatePrefix } from "../core/validation";
import { SLOT_COUNT, slotOf } from "../slots/partition";

/**
 * A tenant placement (docs/architecture.md, "Tenant placement"): the keys
 * under `prefix` live on shards of their own. Each slot's keys under the
 * prefix move there one slot at a time; until slot n has, `slots[n]` is
 * null and those keys stay with the slot's owner in the main map.
 */
export interface PlacementMap {
  readonly id: number;
  readonly prefix: string;
  /** `slots[n]`: the shard that holds the prefix's keys of slot n, or null. */
  readonly slots: readonly (string | null)[];
}

/** A versioned assignment of every slot to a shard. */
export interface ShardMap {
  /** Increases by one with every change. Never reused. */
  readonly version: number;
  /** `slots[n]` is the name of the shard that owns slot n. */
  readonly slots: readonly string[];
  /**
   * Tenant placements, absent while there are none (as a map from before
   * placements has none): routing then never looks further than `slots`.
   */
  readonly placements?: readonly PlacementMap[];
}

/** One slot changing owner. */
export interface SlotMove {
  readonly slot: number;
  readonly from: string;
  readonly to: string;
}

/** The name of the one Directory instance (directory.ts). */
export const DIRECTORY_NAME = "directory";

/** The KV key under which the Directory publishes the map. */
export const SHARD_MAP_KV_KEY = "shard-map";

/** Shards a brand-new deployment starts with. */
export const INITIAL_SHARD_COUNT = 4;

/**
 * Most shards a map may name. Kept well below SLOT_COUNT so every shard
 * always owns several slots.
 */
export const MAX_SHARD_COUNT = 64;

/** Returns the Durable Object name of the shard with the given index. */
export function shardName(index: number): string {
  return `shard-${index}`;
}

/** Returns the names of the first `count` shards. */
export function shardNames(count: number): string[] {
  return Array.from({ length: count }, (_, index) => shardName(index));
}

/** Builds version 1 of the map: slots dealt out evenly, round-robin. */
export function initialShardMap(shardCount: number): ShardMap {
  const names = shardNames(shardCount);
  return {
    version: 1,
    // Safe: the index is always below names.length.
    slots: Array.from(
      { length: SLOT_COUNT },
      (_, slot) => names[slot % names.length] as string,
    ),
  };
}

/** Returns the shard that owns `slot` according to `map`. */
export function ownerOfSlot(map: ShardMap, slot: number): string {
  const owner = map.slots[slot];
  if (owner === undefined) {
    throw new RangeError(`slot ${slot} is outside the shard map`);
  }
  return owner;
}

/** The placement whose prefix `key` is under, or null. */
export function placementOfKey(
  map: ShardMap,
  key: string,
): PlacementMap | null {
  const placements = map.placements;
  if (placements === undefined) {
    return null;
  }
  for (const placement of placements) {
    if (key.startsWith(placement.prefix)) {
      return placement;
    }
  }
  return null;
}

/**
 * Returns the shard that holds `key` according to `map`: the owner of its
 * slot, or, for a key under a placement whose slot has moved there, the
 * placement's shard. With no placement this is exactly
 * `ownerOfSlot(map, slotOf(key))`. Lease and queue names route as keys.
 */
export function ownerOfKey(map: ShardMap, key: string): string {
  const slot = slotOf(key);
  const placed = placementOfKey(map, key)?.slots[slot] ?? null;
  return placed ?? ownerOfSlot(map, slot);
}

/** The placement shards that hold a slot of some placement. */
export function placementShards(map: ShardMap): string[] {
  const names = new Set<string>();
  for (const placement of map.placements ?? []) {
    for (const owner of placement.slots) {
      if (owner !== null) {
        names.add(owner);
      }
    }
  }
  return [...names];
}

/**
 * Every shard that holds data by `map`: the owners of slots and the
 * shards of placements. What a sweep, a backup listing or the feed
 * settings must reach.
 */
export function allShards(map: ShardMap): string[] {
  return [...new Set([...map.slots, ...placementShards(map)])];
}

/** Most shards one placement may have. */
export const MAX_PLACEMENT_SHARDS = 16;

/** Most placements a deployment may have. */
export const MAX_PLACEMENTS = 32;

/**
 * Checks a placement's prefix: non-empty, a valid prefix, and without
 * `{` or `}`. A prefix without a hash tag is what keeps every scan and
 * change feed (which name a whole `{tag}`) either wholly inside a
 * placement or wholly outside it: a range that names a tag cannot be a
 * prefix of a placement's prefix.
 * @throws DomainError `invalid_request`.
 */
export function validatePlacementPrefix(prefix: unknown): string {
  if (typeof prefix !== "string" || prefix.length === 0) {
    throw new DomainError(
      "invalid_request",
      "prefix must be a non-empty string",
    );
  }
  validatePrefix(prefix);
  if (prefix.includes("{") || prefix.includes("}")) {
    throw new DomainError(
      "invalid_request",
      "a placement's prefix may not contain { or }",
    );
  }
  return prefix;
}

/**
 * Checks a placement id from a path: a positive integer.
 * @throws DomainError `invalid_request`.
 */
export function validatePlacementId(segment: string): number {
  const id = /^[1-9]\d{0,8}$/.test(segment) ? Number(segment) : NaN;
  if (!Number.isSafeInteger(id)) {
    throw new DomainError(
      "invalid_request",
      "a placement id is a positive integer",
    );
  }
  return id;
}

/** Whether one of two prefixes is a prefix of the other. */
export function prefixesNest(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

/** The shard of placement `id` that takes slot `slot`. */
export function placementShardName(
  id: number,
  shardCount: number,
  slot: number,
): string {
  return `placement-${id}-shard-${slot % shardCount}`;
}

/** Returns the slots each shard owns, keyed by shard name. */
export function slotsByShard(map: ShardMap): Map<string, number[]> {
  const byShard = new Map<string, number[]>();
  map.slots.forEach((shard, slot) => {
    const owned = byShard.get(shard) ?? [];
    owned.push(slot);
    byShard.set(shard, owned);
  });
  return byShard;
}

/**
 * Computes how many slots each target shard should end up with. Shards that
 * currently hold the most get the leftover slots, which keeps movement
 * minimal.
 */
function quotas(
  owned: Map<string, number[]>,
  targets: readonly string[],
): Map<string, number> {
  const base = Math.floor(SLOT_COUNT / targets.length);
  const leftover = SLOT_COUNT % targets.length;
  const byCurrentSize = [...targets].sort(
    (a, b) =>
      (owned.get(b)?.length ?? 0) - (owned.get(a)?.length ?? 0) ||
      // semguard: -keys-compared-in-sqlite-order -- a tie-break of ASCII shard names; plans must not change
      a.localeCompare(b),
  );
  return new Map(
    byCurrentSize.map((shard, rank) => [
      shard,
      base + (rank < leftover ? 1 : 0),
    ]),
  );
}

/**
 * Plans the smallest set of slot moves that spreads all slots evenly over
 * `targets`. Shards not in `targets` are emptied. Deterministic: the same
 * inputs always give the same plan.
 */
export function planRebalance(
  map: ShardMap,
  targets: readonly string[],
): SlotMove[] {
  const owned = slotsByShard(map);
  const quota = quotas(owned, targets);

  // Slots each shard must give up: everything above its quota (all of them
  // for a shard that is being removed).
  const surplus: { slot: number; from: string }[] = [];
  for (const [shard, slots] of [...owned].sort(([a], [b]) =>
    // semguard: -keys-compared-in-sqlite-order -- a tie-break of ASCII shard names; plans must not change
    a.localeCompare(b),
  )) {
    for (const slot of slots.slice(quota.get(shard) ?? 0)) {
      surplus.push({ slot, from: shard });
    }
  }

  const moves: SlotMove[] = [];
  for (const shard of targets) {
    const missing = (quota.get(shard) ?? 0) - (owned.get(shard)?.length ?? 0);
    for (let taken = 0; taken < missing; taken++) {
      const next = surplus.shift();
      if (next === undefined) {
        throw new Error("rebalance plan ran out of surplus slots");
      }
      moves.push({ slot: next.slot, from: next.from, to: shard });
    }
  }
  return moves.sort((a, b) => a.slot - b.slot);
}

/**
 * Validates a value read from KV (or anywhere untrusted) as a shard map.
 * Returns null instead of throwing: a missing or corrupt hint is not an
 * error, it just means "ask the Directory".
 */
export function parseShardMap(value: unknown): ShardMap | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const { version, slots, placements } = value as Record<string, unknown>;
  if (
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    !Array.isArray(slots) ||
    slots.length !== SLOT_COUNT ||
    !slots.every((shard) => typeof shard === "string" && shard.length > 0)
  ) {
    return null;
  }
  if (placements === undefined) {
    return { version, slots: slots as string[] };
  }
  const parsed = parsePlacements(placements);
  return parsed === null
    ? null
    : { version, slots: slots as string[], placements: parsed };
}

/** Validates the placements of a map, or null. */
function parsePlacements(value: unknown): PlacementMap[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const out: PlacementMap[] = [];
  for (const entry of value as unknown[]) {
    if (typeof entry !== "object" || entry === null) {
      return null;
    }
    const { id, prefix, slots } = entry as Record<string, unknown>;
    if (
      typeof id !== "number" ||
      !Number.isSafeInteger(id) ||
      id < 1 ||
      typeof prefix !== "string" ||
      prefix.length === 0 ||
      !Array.isArray(slots) ||
      slots.length !== SLOT_COUNT ||
      !slots.every(
        (shard) =>
          shard === null || (typeof shard === "string" && shard.length > 0),
      )
    ) {
      return null;
    }
    out.push({ id, prefix, slots: slots as (string | null)[] });
  }
  return out;
}
