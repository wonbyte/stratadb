import { describe, expect, it } from "vitest";
import { SLOT_COUNT, slotOf } from "../../src/slots/partition";
import {
  INITIAL_SHARD_COUNT,
  initialShardMap,
  MAX_SHARD_COUNT,
  ownerOfSlot,
  parseShardMap,
  planRebalance,
  shardNames,
  slotsByShard,
  type ShardMap,
} from "../../src/cluster/shard-map";

describe("slotOf", () => {
  it("is pinned: these values must never change once data exists", () => {
    // If this test fails, the hash changed and every stored key would be
    // looked up in the wrong slot. Do not update the expectations.
    expect(slotOf("")).toBe(217);
    expect(slotOf("a")).toBe(32);
    expect(slotOf("alice")).toBe(197);
    expect(slotOf("user:42")).toBe(233);
    expect(slotOf("café \u{1f600}")).toBe(186);
  });

  it("always returns a valid slot", () => {
    for (let index = 0; index < 2_000; index++) {
      const slot = slotOf(`key-${index}`);
      expect(Number.isInteger(slot)).toBe(true);
      expect(slot).toBeGreaterThanOrEqual(0);
      expect(slot).toBeLessThan(SLOT_COUNT);
    }
  });

  it("spreads sequential keys over all slots without heavy skew", () => {
    const counts = new Array<number>(SLOT_COUNT).fill(0);
    const total = SLOT_COUNT * 200;
    for (let index = 0; index < total; index++) {
      const slot = slotOf(`user:${index}`);
      counts[slot] = (counts[slot] ?? 0) + 1;
    }
    // The mean is 200 per slot. A broken hash would leave slots empty or
    // pile keys into a few.
    expect(Math.min(...counts)).toBeGreaterThan(100);
    expect(Math.max(...counts)).toBeLessThan(300);
  });
});

function sizes(map: ShardMap): number[] {
  return [...slotsByShard(map).values()].map((slots) => slots.length);
}

/** Applies a plan to a map, as the Directory does one move at a time. */
function applyPlan(map: ShardMap, targets: readonly string[]): ShardMap {
  const slots = [...map.slots];
  for (const move of planRebalance(map, targets)) {
    expect(slots[move.slot]).toBe(move.from);
    slots[move.slot] = move.to;
  }
  return { version: map.version + 1, slots };
}

describe("initialShardMap", () => {
  it("assigns every slot, evenly", () => {
    const map = initialShardMap(INITIAL_SHARD_COUNT);
    expect(map.version).toBe(1);
    expect(map.slots).toHaveLength(SLOT_COUNT);
    expect(sizes(map)).toEqual(
      new Array(INITIAL_SHARD_COUNT).fill(SLOT_COUNT / INITIAL_SHARD_COUNT),
    );
  });

  it("rejects a slot outside the map", () => {
    const map = initialShardMap(2);
    expect(ownerOfSlot(map, 0)).toBe("shard-0");
    expect(() => ownerOfSlot(map, SLOT_COUNT)).toThrow(RangeError);
  });
});

describe("planRebalance", () => {
  it("plans nothing when the map is already balanced", () => {
    const map = initialShardMap(4);
    expect(planRebalance(map, shardNames(4))).toEqual([]);
  });

  it("grows by moving only what the new shard needs", () => {
    const map = initialShardMap(4);
    const moves = planRebalance(map, shardNames(5));
    // 256 / 5 = 51 remainder 1: the new shard receives 51 slots.
    expect(moves).toHaveLength(51);
    expect(moves.every((move) => move.to === "shard-4")).toBe(true);
    const after = applyPlan(map, shardNames(5));
    expect(sizes(after).sort()).toEqual([51, 51, 51, 51, 52]);
  });

  it("shrinks by emptying the removed shards", () => {
    const map = initialShardMap(4);
    const after = applyPlan(map, shardNames(2));
    expect([...slotsByShard(after).keys()].sort()).toEqual([
      "shard-0",
      "shard-1",
    ]);
    expect(sizes(after)).toEqual([128, 128]);
    // Only the 128 slots of the two removed shards moved.
    expect(planRebalance(map, shardNames(2))).toHaveLength(128);
  });

  it("stays balanced through a sequence of changes", () => {
    let map = initialShardMap(1);
    for (const count of [3, 7, 2, MAX_SHARD_COUNT, 5, 1]) {
      map = applyPlan(map, shardNames(count));
      const shardSizes = sizes(map);
      expect(shardSizes).toHaveLength(count);
      expect(shardSizes.reduce((sum, size) => sum + size, 0)).toBe(SLOT_COUNT);
      expect(Math.max(...shardSizes) - Math.min(...shardSizes)).toBeLessThan(2);
    }
  });

  it("never moves a slot twice in one plan", () => {
    const moves = planRebalance(initialShardMap(4), shardNames(9));
    expect(new Set(moves.map((move) => move.slot)).size).toBe(moves.length);
    expect(moves.every((move) => move.from !== move.to)).toBe(true);
  });

  it("is deterministic", () => {
    const map = initialShardMap(4);
    expect(planRebalance(map, shardNames(6))).toEqual(
      planRebalance(map, shardNames(6)),
    );
  });
});

describe("parseShardMap", () => {
  const valid = initialShardMap(3);

  it("accepts a well-formed map, including after a JSON round trip", () => {
    expect(parseShardMap(JSON.parse(JSON.stringify(valid)))).toEqual(valid);
  });

  it.each([
    ["null", null],
    ["a string", "shard-map"],
    ["an empty object", {}],
    ["version zero", { ...valid, version: 0 }],
    ["a fractional version", { ...valid, version: 1.5 }],
    ["too few slots", { version: 1, slots: valid.slots.slice(1) }],
    ["a non-string owner", { version: 1, slots: [...valid.slots.slice(1), 7] }],
    ["an empty owner", { version: 1, slots: [...valid.slots.slice(1), ""] }],
  ])("rejects %s", (_label, value) => {
    expect(parseShardMap(value)).toBeNull();
  });
});
