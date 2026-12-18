import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Directory } from "../../src/directory/directory";
import type { Account } from "../../src/ledger/ledger";
import { SLOT_COUNT, slotOf } from "../../src/slots/partition";
import type { Shard } from "../../src/shard/shard";
import {
  INITIAL_SHARD_COUNT,
  ownerOfSlot,
  parseShardMap,
  SHARD_MAP_KV_KEY,
  slotsByShard,
} from "../../src/cluster/shard-map";
import {
  allShardNames,
  auditAll,
  directory,
  evictEverything,
  finishRebalance,
  ownerCounts,
  planRebalance,
  resetCluster,
  shardStub,
  status,
} from "../support/cluster";
import { call, callJson, INITIAL_MAP, uniqueOnShard } from "../support/helpers";
import { runtimeNow } from "../support/clock";

beforeEach(resetCluster);

/** Writes `count` keys through the Worker and returns key -> value. */
async function writeKeys(count: number): Promise<Map<string, string>> {
  const written = new Map<string, string>();
  for (let index = 0; index < count; index++) {
    const key = `data-${index}`;
    const value = `value-${index}`;
    const response = await call(`/kv/${key}`, { method: "PUT", body: value });
    expect(response.status).toBe(201);
    await response.body?.cancel();
    written.set(key, value);
  }
  return written;
}

/** Asserts that every key reads back, through the Worker, unchanged. */
async function expectKeys(written: Map<string, string>): Promise<void> {
  for (const [key, value] of written) {
    const response = await call(`/kv/${key}`);
    expect(response.status, key).toBe(200);
    expect(await response.text()).toBe(value);
  }
}

/** Creates a bank and three funded users on one shard; returns their ids. */
async function openLedger(): Promise<string[]> {
  const home = "shard-0";
  const bank = uniqueOnShard("bank", home);
  const users = [1, 2, 3].map(() => uniqueOnShard("user", home));
  await (
    await callJson("PUT", `/ledger/accounts/${bank}`, { kind: "system" })
  ).body?.cancel();
  for (const user of users) {
    await (
      await callJson("PUT", `/ledger/accounts/${user}`, {})
    ).body?.cancel();
    const funded = await callJson(
      "POST",
      "/ledger/transfers",
      { fromAccount: bank, toAccount: user, amount: 1_000 },
      { "idempotency-key": `fund-${user}` },
    );
    expect(funded.status).toBe(201);
    await funded.body?.cancel();
  }
  return [bank, ...users];
}

async function readAccounts(ids: readonly string[]): Promise<Account[]> {
  const accounts: Account[] = [];
  for (const id of ids) {
    const response = await call(`/ledger/accounts/${id}`);
    expect(response.status, id).toBe(200);
    accounts.push(await response.json<Account>());
  }
  return accounts;
}

async function expectExclusiveOwnership(): Promise<void> {
  for (const [slot, owners] of await ownerCounts()) {
    expect(owners, `slot ${slot}`).toBeLessThanOrEqual(1);
  }
}

describe("bootstrap", () => {
  it("creates version 1, assigns every slot once and publishes to KV", async () => {
    const map = await directory().getMap();
    expect(map).toEqual(INITIAL_MAP);

    const counts = await ownerCounts();
    expect(counts.size).toBe(SLOT_COUNT);
    expect([...counts.values()].every((owners) => owners === 1)).toBe(true);
    for (const [name, slots] of slotsByShard(map)) {
      const records = await shardStub(name).listSlots();
      expect(records.map((record) => record.slot)).toEqual(slots);
    }

    const published = parseShardMap(
      await env.SHARD_MAP.get(SHARD_MAP_KV_KEY, "json"),
    );
    expect(published).toEqual(map);
    expect((await status()).publishedVersion).toBe(1);
  });

  it("gives concurrent first callers the same map", async () => {
    const maps = await Promise.all(
      Array.from({ length: 8 }, () => directory().getMap()),
    );
    expect(new Set(maps.map((map) => JSON.stringify(map))).size).toBe(1);
    await expectExclusiveOwnership();
  });

  it("finishes a bootstrap that was interrupted before the shards were told", async () => {
    // Plant the state a crash would leave: the map row exists but no shard
    // has been assigned anything.
    await runInDurableObject(directory(), (_instance: Directory, state) => {
      state.storage.sql.exec(
        `INSERT INTO shard_map (id, version, slots, state, published_version)
         VALUES (1, 1, ?, 'assigning', 0)`,
        JSON.stringify(INITIAL_MAP.slots),
      );
    });
    expect((await ownerCounts()).size).toBe(0);

    await directory().getMap();
    expect((await ownerCounts()).size).toBe(SLOT_COUNT);
  });

  it("survives eviction without re-creating the map", async () => {
    await directory().getMap();
    await evictEverything();
    expect(await directory().getMap()).toEqual(INITIAL_MAP);
  });
});

describe("rebalance", () => {
  it("logs a move's slot, shards and state, never its copy cursor", async () => {
    const written = await writeKeys(40);
    const spy = vi.spyOn(console, "log");
    try {
      await planRebalance(INITIAL_SHARD_COUNT + 1);
      await finishRebalance();
      const lines = spy.mock.calls.map((call) => String(call[0]));
      const committed = lines
        .filter((line) => line.includes('"slot move committed"'))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(committed.length).toBeGreaterThan(0);
      for (const line of committed) {
        expect(Object.keys(line).sort()).toEqual(
          [
            "level",
            "message",
            "slot",
            "moveId",
            "fromShard",
            "toShard",
            "state",
            "fence",
            "commitVersion",
            "version",
          ].sort(),
        );
      }
      const text = lines.join("\n");
      for (const key of written.keys()) {
        expect(text).not.toContain(`"${key}"`);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("moves slots to a new shard and keeps every key and balance", async () => {
    const written = await writeKeys(120);
    const accountIds = await openLedger();
    const accountsBefore = await readAccounts(accountIds);

    const plan = await planRebalance(INITIAL_SHARD_COUNT + 1);
    expect(plan).toEqual({ ok: true, value: { version: 1, plannedMoves: 51 } });
    await finishRebalance();

    const after = await status();
    expect(after.moves).toEqual([]);
    // One map version per moved slot.
    expect(after.map.version).toBe(1 + 51);
    expect(after.publishedVersion).toBe(after.map.version);
    expect(slotsByShard(after.map).get("shard-4")).toHaveLength(51);

    // Some of the test data really did move.
    const moved = [...written.keys()].filter(
      (key) => ownerOfSlot(after.map, slotOf(key)) === "shard-4",
    );
    expect(moved.length).toBeGreaterThan(5);

    await expectKeys(written);
    expect(await readAccounts(accountIds)).toEqual(accountsBefore);

    const audits = await auditAll();
    expect(audits.every((audit) => audit.consistent)).toBe(true);
    expect(audits.reduce((sum, audit) => sum + audit.balanceSum, 0)).toBe(0);

    const counts = await ownerCounts();
    expect(counts.size).toBe(SLOT_COUNT);
    expect([...counts.values()].every((owners) => owners === 1)).toBe(true);
  });

  it("leaves no data behind on the shards that gave slots away", async () => {
    const written = await writeKeys(80);
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    await finishRebalance();
    const { map } = await status();

    let rows = 0;
    for (const name of allShardNames()) {
      rows += await runInDurableObject(
        shardStub(name),
        (_instance: Shard, state) => {
          // Every row a shard holds must be in a slot the map gives it.
          const held = state.storage.sql
            .exec<{ slot: number }>(
              "SELECT slot FROM kv_versions WHERE superseded_seq IS NULL",
            )
            .toArray();
          for (const { slot } of held) {
            expect(ownerOfSlot(map, slot)).toBe(name);
          }
          return held.length;
        },
      );
    }
    // Each key exists exactly once in the whole cluster.
    expect(rows).toBe(written.size);
  });

  it("shrinks: removed shards end up owning and holding nothing", async () => {
    const written = await writeKeys(60);
    await planRebalance(2);
    await finishRebalance();

    const { map } = await status();
    expect([...slotsByShard(map).keys()].sort()).toEqual([
      "shard-0",
      "shard-1",
    ]);
    for (const name of ["shard-2", "shard-3"]) {
      const records = await shardStub(name).listSlots();
      expect(records.every((record) => record.state === "released")).toBe(true);
    }
    await expectKeys(written);
  });

  it("plans nothing when the cluster is already balanced", async () => {
    // The real method this time: with nothing to move it must not even
    // set an alarm.
    const plan = await directory().rebalance(INITIAL_SHARD_COUNT);
    expect(plan).toEqual({ ok: true, value: { version: 1, plannedMoves: 0 } });
    expect(await runDurableObjectAlarm(directory())).toBe(false);
  });

  it("answers a retried request with the plan already in progress", async () => {
    const first = await planRebalance(INITIAL_SHARD_COUNT + 1);
    const retry = await directory().rebalance(INITIAL_SHARD_COUNT + 1);
    expect(retry).toEqual(first);
    // Nothing was planned twice.
    expect((await status()).moves).toHaveLength(51);
    await finishRebalance();
  });

  it("refuses a second rebalance while one is in progress", async () => {
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const second = await directory().rebalance(INITIAL_SHARD_COUNT + 2);
    expect(second.ok === false && second.error.code).toBe(
      "rebalance_in_progress",
    );
    await finishRebalance();
    const third = await planRebalance(INITIAL_SHARD_COUNT + 2);
    expect(third.ok).toBe(true);
  });

  it.each([0, -1, 1.5, 65, Number.NaN])(
    "rejects shardCount %s",
    async (shardCount) => {
      const plan = await directory().rebalance(shardCount);
      expect(plan.ok === false && plan.error.code).toBe("invalid_request");
    },
  );
});

describe("rebalance under failure", () => {
  it("survives eviction of every object between every step", async () => {
    const written = await writeKeys(60);
    const accountIds = await openLedger();
    const accountsBefore = await readAccounts(accountIds);
    await planRebalance(INITIAL_SHARD_COUNT + 1);

    // Single-step the first moves with a full "power cut" after each step,
    // checking the safety property each time.
    const STEPS_WITH_EVICTION = 45;
    for (let step = 0; step < STEPS_WITH_EVICTION; step++) {
      expect(await directory().stepMoves()).toBe("advanced");
      await evictEverything();
      await expectExclusiveOwnership();
    }
    // The plan is far from finished: the remaining work lives in the
    // Directory's table, not in anything the evictions could have dropped.
    expect((await status()).moves.length).toBeGreaterThan(0);

    while ((await directory().stepMoves()) !== "idle") {
      // Run the rest without evictions.
    }
    expect((await status()).map.version).toBe(1 + 51);
    await expectKeys(written);
    expect(await readAccounts(accountIds)).toEqual(accountsBefore);
    await expectExclusiveOwnership();
  });

  it("tolerates every step being executed twice at the same time", async () => {
    const written = await writeKeys(60);
    await planRebalance(INITIAL_SHARD_COUNT + 1);

    for (;;) {
      // Two overlapping runs of the same step, as when an alarm and a
      // retried alarm overlap.
      const outcomes = await Promise.all([
        directory().stepMoves(),
        directory().stepMoves(),
      ]);
      await expectExclusiveOwnership();
      if (outcomes.every((outcome) => outcome === "idle")) {
        break;
      }
    }
    const after = await status();
    // Each slot was committed exactly once despite the duplicated steps.
    expect(after.map.version).toBe(1 + 51);
    expect(after.moves).toEqual([]);
    await expectKeys(written);
  });

  it("carries out a plan through the real alarm, with no help", async () => {
    const written = await writeKeys(40);
    // The production path: rebalance() arms the alarm, and the alarm
    // handler reschedules itself until the plan is complete.
    const plan = await directory().rebalance(INITIAL_SHARD_COUNT + 1);
    expect(plan.ok).toBe(true);
    await vi.waitFor(
      async () => {
        const current = await status();
        expect(current.moves).toEqual([]);
        expect(current.publishedVersion).toBe(1 + 51);
      },
      { timeout: 30_000, interval: 100 },
    );
    await expectKeys(written);
    await expectExclusiveOwnership();
  });

  it("keeps the alarm alive when a step fails, and recovers once it can", async () => {
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const [firstMove] = (await status()).moves;
    if (firstMove === undefined) {
      throw new Error("expected a planned move");
    }

    // Make the first step fail: the source "forgets" the slot, so freezing
    // it is rejected.
    const source = shardStub(firstMove.from);
    await runInDurableObject(source, (_instance: Shard, state) => {
      state.storage.sql.exec(
        "UPDATE slots SET state = 'released' WHERE slot = ?",
        firstMove.slot,
      );
    });

    // Arm the alarm far in the future and trigger it by hand. The handler
    // must swallow the failure and schedule itself again.
    const FAR_FUTURE_MS = 3_600_000;
    await runInDurableObject(directory(), (_instance: Directory, state) =>
      state.storage.setAlarm(runtimeNow() + FAR_FUTURE_MS),
    );
    expect(await runDurableObjectAlarm(directory())).toBe(true);
    const rescheduledFor = await runInDurableObject(
      directory(),
      (_instance: Directory, state) => state.storage.getAlarm(),
    );
    expect(rescheduledFor).not.toBeNull();
    // Rescheduled soon (a retry delay), not left at the far-future time.
    expect(rescheduledFor ?? 0).toBeLessThan(runtimeNow() + FAR_FUTURE_MS / 2);

    // The failing move stays where it was; the others go on meanwhile.
    const stuck = await status();
    expect(
      stuck.moves.find((move) => move.slot === firstMove.slot),
    ).toMatchObject({ state: "pending" });
    expect(ownerOfSlot(stuck.map, firstMove.slot)).toBe(firstMove.from);
    expect(stuck.map.version).toBeGreaterThan(1);

    // Repair the shard; the plan now completes.
    await runInDurableObject(source, (_instance: Shard, state) => {
      state.storage.sql.exec(
        "UPDATE slots SET state = 'owned' WHERE slot = ?",
        firstMove.slot,
      );
    });
    await finishRebalance();
    expect((await status()).moves).toEqual([]);
    expect((await status()).map.version).toBe(1 + 51);
  });

  it("publishes the map later if KV was unavailable at commit time", async () => {
    await directory().getMap();
    // Simulate a publish that never happened.
    await runInDurableObject(directory(), (_instance: Directory, state) => {
      state.storage.sql.exec("UPDATE shard_map SET published_version = 0");
    });
    await env.SHARD_MAP.delete(SHARD_MAP_KV_KEY);

    expect(await directory().stepMoves()).toBe("published");
    expect(await directory().stepMoves()).toBe("idle");
    expect(
      parseShardMap(await env.SHARD_MAP.get(SHARD_MAP_KV_KEY, "json")),
    ).toEqual(INITIAL_MAP);
  });
});

describe("publishing the map during a rebalance", () => {
  it("completes every slot move while KV writes fail, then publishes once KV is back", async () => {
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const failingKv = {
      ...env.SHARD_MAP,
      put: () => Promise.reject(new Error("KV is unavailable")),
      get: env.SHARD_MAP.get.bind(env.SHARD_MAP),
    } as unknown as KVNamespace;

    const remaining = await runInDurableObject(
      directory(),
      async (instance: Directory) => {
        // Swap the binding inside the running object: `env` is protected on
        // DurableObject, and this is the only way to make KV fail for it.
        const target = instance as unknown as { env: Cloudflare.Env };
        const realEnv = target.env;
        target.env = { ...realEnv, SHARD_MAP: failingKv };
        try {
          for (;;) {
            const before = (await instance.status()).moves.length;
            if (before === 0) {
              return 0;
            }
            await instance.stepMoves();
          }
        } finally {
          target.env = realEnv;
        }
      },
    );
    expect(remaining).toBe(0);
    const stuck = await status();
    expect(stuck.map.version).toBe(1 + 51);
    expect(stuck.publishedVersion).toBeLessThan(stuck.map.version);

    // With KV back, the idle step publishes the final map.
    expect(await directory().stepMoves()).toBe("published");
    expect((await status()).publishedVersion).toBe(1 + 51);
  });
});

describe("moves with a live copy", () => {
  /** A key that lives in `slot`. */
  function keyInSlot(slot: number): string {
    for (let index = 0; ; index++) {
      if (slotOf(`live-${index}`) === slot) {
        return `live-${index}`;
      }
    }
  }

  it("keeps a moving slot writable until the live copy is done", async () => {
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const [move] = (await status()).moves;
    if (move === undefined) {
      throw new Error("expected a planned move");
    }
    const key = keyInSlot(move.slot);
    // pending -> live: tracking is on, the slot still serves.
    await directory().stepMoves();
    expect((await status()).moves[0]?.state).toBe("live");
    const during = await call(`/kv/${key}`, { method: "PUT", body: "during" });
    expect(during.status).toBe(201);
    await during.body?.cancel();
    await finishRebalance();
    const after = await call(`/kv/${key}`);
    expect(await after.text()).toBe("during");
    expect(ownerOfSlot((await status()).map, move.slot)).toBe(move.to);
  });

  it("finishes a move planned before the live copy existed", async () => {
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const [move] = (await status()).moves;
    if (move === undefined) {
      throw new Error("expected a planned move");
    }
    const key = keyInSlot(move.slot);
    const write = await call(`/kv/${key}`, { method: "PUT", body: "old" });
    await write.body?.cancel();
    // As an old Directory left it: both sides opened and frozen, the move
    // in `copying`, and no move record on either shard.
    const legacyId = `legacy-${move.slot}`;
    for (const [name, role] of [
      [move.to, "import"],
      [move.from, "export"],
    ] as const) {
      const shard = shardStub(name);
      const result =
        role === "import"
          ? await shard.beginSlotImport(move.slot, legacyId)
          : await shard.beginSlotExport(move.slot, legacyId);
      expect(result.ok).toBe(true);
      await runInDurableObject(shard, (_instance: Shard, state) => {
        state.storage.sql.exec("DELETE FROM slot_moves");
      });
    }
    await runInDurableObject(directory(), (_instance: Directory, state) => {
      state.storage.sql.exec(
        "UPDATE moves SET state = 'copying', move_id = ? WHERE slot = ?",
        legacyId,
        move.slot,
      );
    });
    await finishRebalance();
    const after = await call(`/kv/${key}`);
    expect(await after.text()).toBe("old");
    expect(ownerOfSlot((await status()).map, move.slot)).toBe(move.to);
  });
});
