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

import { SLOT_COUNT } from "../slots/partition";

/** A versioned assignment of every slot to a shard. */
export interface ShardMap {
  /** Increases by one with every change. Never reused. */
  readonly version: number;
  /** `slots[n]` is the name of the shard that owns slot n. */
  readonly slots: readonly string[];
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
  const { version, slots } = value as Record<string, unknown>;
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
  return { version, slots: slots as string[] };
}
