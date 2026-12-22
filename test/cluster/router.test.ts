import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Directory } from "../../src/directory/directory";
import type { Move } from "../../src/directory/store";
import type { Shard } from "../../src/shard/shard";
import { DomainError } from "../../src/core/errors";
import { slotOf } from "../../src/slots/partition";
import {
  callOwner,
  clearMapCache,
  clearSharedRead,
  mapSourceFor,
  MAX_ROUTING_ATTEMPTS,
  type MapSource,
  sharedAuthoritativeRead,
} from "../../src/cluster/router";
import {
  INITIAL_SHARD_COUNT,
  ownerOfSlot,
  SHARD_MAP_KV_KEY,
  type ShardMap,
} from "../../src/cluster/shard-map";
import {
  directory,
  finishRebalance,
  freezeFirstMove,
  planRebalance,
  resetCluster,
  shardStub,
  status,
} from "../support/cluster";
import {
  call,
  callJson,
  type ErrorBody,
  get,
  INITIAL_MAP,
} from "../support/helpers";

beforeEach(resetCluster);

/** Returns a key that hashes to `slot`. */
function keyInSlot(slot: number): string {
  for (let index = 0; ; index++) {
    const key = `routed-${index}`;
    if (slotOf(key) === slot) {
      return key;
    }
  }
}

async function httpPut(key: string, value: string): Promise<Response> {
  const response = await call(`/kv/${key}`, { method: "PUT", body: value });
  await response.body?.cancel();
  return response;
}

/**
 * Plans a rebalance to one more shard (without the alarm, so the test
 * controls every step) and returns the first planned move.
 */
async function startRebalance(): Promise<Move> {
  await planRebalance(INITIAL_SHARD_COUNT + 1);
  const [first] = (await status()).moves;
  if (first === undefined) {
    throw new Error("expected a planned move");
  }
  return first;
}

/** Wraps the real map source and counts how often each side is read. */
function countingSource(overrides: Partial<MapSource> = {}): {
  source: MapSource;
  reads: { hint: number; authoritative: number };
} {
  const real = mapSourceFor(env);
  const reads = { hint: 0, authoritative: 0 };
  const source: MapSource = {
    readHint() {
      reads.hint += 1;
      return (overrides.readHint ?? real.readHint)();
    },
    readAuthoritative() {
      reads.authoritative += 1;
      return (overrides.readAuthoritative ?? real.readAuthoritative)();
    },
  };
  return { source, reads };
}

const noSleep = (): Promise<void> => Promise.resolve();

describe("map sources", () => {
  it("asks the Directory when KV has no map, then uses the cache", async () => {
    const { source, reads } = countingSource();
    for (let request = 0; request < 3; request++) {
      await callOwner(env, ["k"], (shard) => get(shard, "k"), { source });
    }
    // One hint read (empty), one authoritative read, then cached.
    expect(reads).toEqual({ hint: 1, authoritative: 1 });
  });

  it("uses the KV hint without calling the Directory when it is right", async () => {
    await directory().getMap();
    clearMapCache();
    const { source, reads } = countingSource();
    await callOwner(env, ["k"], (shard) => get(shard, "k"), { source });
    expect(reads).toEqual({ hint: 1, authoritative: 0 });
  });

  it("ignores a corrupt hint", async () => {
    await directory().getMap();
    await env.SHARD_MAP.put(SHARD_MAP_KV_KEY, JSON.stringify({ version: "x" }));
    clearMapCache();
    const { source, reads } = countingSource();
    await callOwner(env, ["k"], (shard) => get(shard, "k"), { source });
    expect(reads).toEqual({ hint: 1, authoritative: 1 });
  });
});

describe("stale shard map", () => {
  it("recovers through the Worker when KV still holds the old map", async () => {
    // Find a slot the rebalance will move, and store a key in it first.
    const move = await startRebalance();
    const key = keyInSlot(move.slot);
    // (The slot is not frozen yet: no step has run.)
    expect((await httpPut(key, "before")).status).toBe(201);
    await finishRebalance();

    // KV "has not caught up": it still serves version 1, and this isolate
    // starts cold, so it will route to the old owner.
    await env.SHARD_MAP.put(SHARD_MAP_KV_KEY, JSON.stringify(INITIAL_MAP));
    clearMapCache();
    expect(ownerOfSlot(INITIAL_MAP, move.slot)).toBe(move.from);

    const read = await call(`/kv/${key}`);
    expect(read.status).toBe(200);
    expect(await read.text()).toBe("before");

    // Writes are corrected the same way and land on the new owner only.
    clearMapCache();
    expect((await httpPut(key, "after")).status).toBe(200);
    expect(await get(shardStub(move.to), key)).toEqual({
      ok: true,
      value: "after",
    });
    const onOldOwner = await get(shardStub(move.from), key);
    expect(onOldOwner.ok === false && onOldOwner.error.code).toBe("stale_map");
  });

  it("corrects itself with exactly one extra lookup", async () => {
    const move = await startRebalance();
    const key = keyInSlot(move.slot);
    await finishRebalance();
    clearMapCache();

    const stale: ShardMap = INITIAL_MAP;
    const { source, reads } = countingSource({
      readHint: () => Promise.resolve(stale),
    });
    const value = await callOwner(env, [key], (shard) => get(shard, key), {
      source,
    });
    expect(value).toBeNull();
    expect(reads).toEqual({ hint: 1, authoritative: 1 });

    // The corrected map is now cached: no further lookups, even though the
    // hint source is still stale.
    await callOwner(env, [key], (shard) => get(shard, key), { source });
    expect(reads).toEqual({ hint: 1, authoritative: 1 });
  });

  it("never lets an older hint replace a newer cached map", async () => {
    const move = await startRebalance();
    const key = keyInSlot(move.slot);
    await finishRebalance();
    clearMapCache();
    // Warm the cache with the truth.
    await callOwner(env, [key], (shard) => get(shard, key));

    let shardCalls = 0;
    await callOwner(
      env,
      [key],
      (shard) => {
        shardCalls += 1;
        return get(shard, key);
      },
      { source: countingSource().source },
    );
    // Routed straight to the right shard.
    expect(shardCalls).toBe(1);
  });

  it("gives up with 'unavailable' when the map and a shard disagree for good", async () => {
    // An authoritative source that keeps pointing at a shard which does not
    // own the slot (which would be a bug or a corrupted map).
    const key = "k";
    const wrong: ShardMap = {
      version: 99,
      slots: INITIAL_MAP.slots.map(() => "shard-of-nothing"),
    };
    const { source, reads } = countingSource({
      readHint: () => Promise.resolve(wrong),
      readAuthoritative: () => Promise.resolve(wrong),
    });
    try {
      await callOwner(env, [key], (shard) => get(shard, key), { source });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe("unavailable");
    }
    // Bounded: the first attempt used the hint, the rest the authority.
    expect(reads).toEqual({
      hint: 1,
      authoritative: MAX_ROUTING_ATTEMPTS - 1,
    });
  });
});

describe("rebalance in progress", () => {
  it("answers 503 with Retry-After for a slot that is mid-move, and serves the rest", async () => {
    const move = await startRebalance();
    const frozenKey = keyInSlot(move.slot);
    const otherKey = keyInSlot((move.slot + 1) % 256);
    expect((await httpPut(frozenKey, "v1")).status).toBe(201);

    // The live copy runs, then the source freezes the slot.
    await freezeFirstMove();

    const write = await call(`/kv/${frozenKey}`, { method: "PUT", body: "v2" });
    expect(write.status).toBe(503);
    expect(write.headers.get("retry-after")).toBe("1");
    expect((await write.json<ErrorBody>()).error).toBe("unavailable");
    const read = await call(`/kv/${frozenKey}`);
    expect(read.status).toBe(503);
    await read.body?.cancel();

    // The rejected write changed nothing anywhere.
    for (const name of [move.from, move.to]) {
      const direct = await get(shardStub(name), frozenKey);
      expect(direct.ok === false && direct.error.code).toBe("slot_migrating");
    }

    // Other slots are unaffected while the move is in progress.
    expect((await httpPut(otherKey, "fine")).status).toBe(201);

    // Once the move completes, the same request succeeds on the new owner
    // and still sees the value written before the move.
    await finishRebalance();
    const after = await call(`/kv/${frozenKey}`);
    expect(await after.text()).toBe("v1");
    expect((await httpPut(frozenKey, "v2")).status).toBe(200);
  });

  it("waits out a short freeze instead of failing", async () => {
    const move = await startRebalance();
    const key = keyInSlot(move.slot);
    expect((await httpPut(key, "v1")).status).toBe(201);
    await freezeFirstMove();

    // The "sleep" between attempts is where the move finishes.
    let sleeps = 0;
    const value = await callOwner(env, [key], (shard) => get(shard, key), {
      sleep: async () => {
        sleeps += 1;
        await finishRebalance();
      },
    });
    expect(value).toBe("v1");
    expect(sleeps).toBe(1);
  });

  it("backs off between attempts on a frozen slot", async () => {
    const move = await startRebalance();
    const key = keyInSlot(move.slot);
    await freezeFirstMove();
    let sleeps = 0;
    try {
      await callOwner(env, [key], (shard) => get(shard, key), {
        sleep: () => {
          sleeps += 1;
          return noSleep();
        },
      });
      expect.unreachable();
    } catch (error) {
      expect((error as DomainError).code).toBe("unavailable");
    }
    // None after the last attempt: nothing follows that wait.
    expect(sleeps).toBe(MAX_ROUTING_ATTEMPTS - 1);
  });

  it("keeps a frozen account's balance unreadable rather than stale", async () => {
    const move = await startRebalance();
    const account = keyInSlot(move.slot);
    await (
      await callJson("PUT", `/ledger/accounts/${account}`, {})
    ).body?.cancel();
    await freezeFirstMove();
    const response = await call(`/ledger/accounts/${account}`);
    expect(response.status).toBe(503);
    await response.body?.cancel();
    await finishRebalance();
    const after = await call(`/ledger/accounts/${account}`);
    expect(after.status).toBe(200);
    await after.body?.cancel();
  });
});

describe("admin routes", () => {
  it("GET /admin/shard-map reports the map and moves", async () => {
    const response = await call("/admin/shard-map");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      map: INITIAL_MAP,
      publishedVersion: 1,
      moves: [],
      promotion: null,
    });
  });

  it("POST /admin/rebalance answers 202 and the alarm does the work", async () => {
    const response = await callJson("POST", "/admin/rebalance", {
      shardCount: INITIAL_SHARD_COUNT + 1,
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ version: 1, plannedMoves: 51 });

    // Nothing else is needed: the Directory's alarm carries out the plan.
    await vi.waitFor(
      async () => {
        const done = await call("/admin/shard-map");
        const body = await done.json<{ map: ShardMap; moves: Move[] }>();
        expect(body.moves).toEqual([]);
        expect(body.map.version).toBe(52);
      },
      { timeout: 30_000, interval: 100 },
    );
  });

  it("POST /admin/rebalance answers 409 while a rebalance is in progress", async () => {
    await startRebalance();
    const during = await call("/admin/shard-map");
    expect((await during.json<{ moves: Move[] }>()).moves).toHaveLength(51);

    const again = await callJson("POST", "/admin/rebalance", { shardCount: 6 });
    expect(again.status).toBe(409);
    expect((await again.json<ErrorBody>()).error).toBe("rebalance_in_progress");
  });

  it.each([
    ["a missing shardCount", {}],
    ["a string", { shardCount: "5" }],
    ["zero", { shardCount: 0 }],
    ["too many", { shardCount: 65 }],
  ])("answers 400 for %s", async (_label, body) => {
    const response = await callJson("POST", "/admin/rebalance", body);
    expect(response.status).toBe(400);
    await response.body?.cancel();
  });

  it("answers 405 and 404 like every other route", async () => {
    const wrongMethod = await call("/admin/rebalance");
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("POST, DELETE");
    await wrongMethod.body?.cancel();
    const unknown = await call("/admin/nothing");
    expect(unknown.status).toBe(404);
    await unknown.body?.cancel();
  });
});

describe("review fixes", () => {
  it("routes through the Directory when reading the KV hint fails", async () => {
    await directory().getMap();
    clearMapCache();
    const { source, reads } = countingSource({
      readHint: () => Promise.reject(new Error("KV is unavailable")),
    });
    const value = await callOwner(
      env,
      ["k"],
      (shard) => shard.getValue("k", null),
      {
        source,
      },
    );
    expect(value).toMatchObject({ key: "k", value: null });
    expect(reads).toEqual({ hint: 1, authoritative: 1 });
  });

  it("asks the Directory at most twice, not on every attempt, while a slot is frozen", async () => {
    const move = await startRebalance();
    const key = keyInSlot(move.slot);
    await freezeFirstMove();
    clearMapCache();
    // A stale hint sends the first attempt to the right (frozen) shard.
    const { source, reads } = countingSource({
      readHint: () => Promise.resolve(INITIAL_MAP),
    });
    try {
      await callOwner(env, [key], (shard) => shard.getValue(key, null), {
        source,
        sleep: noSleep,
      });
      expect.unreachable();
    } catch (error) {
      expect((error as DomainError).code).toBe("unavailable");
    }
    expect(reads).toEqual({ hint: 1, authoritative: 2 });
  });

  it("follows a move that commits while it waits for the frozen slot", async () => {
    const move = await startRebalance();
    const key = keyInSlot(move.slot);
    await freezeFirstMove();
    clearMapCache();
    const { source } = countingSource({
      readHint: () => Promise.resolve(INITIAL_MAP),
    });
    let waits = 0;
    const result = await callOwner(
      env,
      [key],
      (shard) => shard.getValue(key, null),
      {
        source,
        sleep: async () => {
          waits += 1;
          if (waits === 3) {
            // The move finishes while the request waits.
            while (
              (await directory().status()).moves.some(
                (pending) => pending.slot === move.slot,
              )
            ) {
              await directory().stepMoves();
            }
          }
        },
      },
    );
    expect(result.value).toBeNull();
  });

  it("does not freeze the source when the target refuses the import", async () => {
    const move = await startRebalance();
    // The target already holds the slot in a state an import cannot start
    // from (as a misnamed restore would leave it).
    await runInDurableObject(shardStub(move.to), (_instance: Shard, state) => {
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO slots (slot, state, map_version) VALUES (?, 'owned', 0)",
        move.slot,
      );
    });
    // Stepped inside the Directory so the expected failure stays local.
    const failure = await runInDurableObject(
      directory(),
      async (instance: Directory) => {
        try {
          await instance.stepMoves();
          return null;
        } catch (error) {
          return (error as DomainError).code;
        }
      },
    );
    expect(failure).toBe("slot_state_conflict");
    const source = await shardStub(move.from).listSlots();
    expect(source.find((record) => record.slot === move.slot)?.state).toBe(
      "owned",
    );
    // The slot is still served.
    const key = keyInSlot(move.slot);
    expect((await httpPut(key, "still-writable")).status).toBe(201);
  });
});

describe("sharedAuthoritativeRead", () => {
  function source(...reads: (() => Promise<ShardMap>)[]): {
    source: MapSource;
    calls: () => number;
  } {
    let calls = 0;
    return {
      source: {
        readHint: () => Promise.resolve(null),
        readAuthoritative: () => {
          const read = reads[Math.min(calls, reads.length - 1)]!;
          calls++;
          return read();
        },
      },
      calls: () => calls,
    };
  }

  beforeEach(() => {
    clearSharedRead();
  });

  it("shares one Directory read between requests that need it together", async () => {
    const { source: s, calls } = source(() => Promise.resolve(INITIAL_MAP));
    const [a, b] = await Promise.all([
      sharedAuthoritativeRead(s),
      sharedAuthoritativeRead(s),
    ]);
    expect(a).toBe(INITIAL_MAP);
    expect(b).toBe(INITIAL_MAP);
    expect(calls()).toBe(1);
  });

  it("stops waiting on a read that never settles, as one left by a cancelled request", async () => {
    // The first read belongs to a request that was cancelled: it never
    // settles. A later request must not hang on it.
    const { source: s, calls } = source(
      () => new Promise<ShardMap>(() => undefined),
      () => Promise.resolve(INITIAL_MAP),
    );
    void sharedAuthoritativeRead(s, 20);
    expect(await sharedAuthoritativeRead(s, 20)).toBe(INITIAL_MAP);
    expect(calls()).toBe(2);
    // Once it is older than the wait, the stuck read is not joined at all.
    expect(await sharedAuthoritativeRead(s, 20)).toBe(INITIAL_MAP);
    expect(calls()).toBe(3);
  });
});
