/**
 * Tenant placement, as clients see it: one slot's keys in two parts (under
 * the placement's prefix and not), each with its holder and sequence.
 * Reads, commits, change sets, undo and fenced writes across the parts;
 * the routes that answer per part; a stale map at every point of a carve;
 * the abort of a placement move whose target is unreachable; and leases,
 * queues, the change feed, a paged listing and large values across a
 * carve.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { Directory } from "../../src/directory/directory";
import type { PlacementStatus } from "../../src/directory/placements";
import { clearMapCache } from "../../src/cluster/router";
import {
  ownerOfSlot,
  placementShardName,
  SHARD_MAP_KV_KEY,
  type ShardMap,
} from "../../src/cluster/shard-map";
import { ABORT_TARGET_MAX_FAILURES } from "../../src/directory/moves";
import { slotOf } from "../../src/slots/partition";
import {
  directory,
  finishRebalance,
  resetCluster,
  shardStub,
} from "../support/cluster";
import { call, callJson, type ErrorBody } from "../support/helpers";

beforeEach(resetCluster);

const PREFIX = "acme/";

/** A hash tag whose keys are in slot 0, whose move is the first. */
function tagInSlotZero(seed: string): string {
  for (let index = 0; ; index++) {
    const tag = `${seed}${index}`;
    if (slotOf(`{${tag}}`) === 0) {
      return tag;
    }
  }
}

async function createPlacement(shards = 1): Promise<PlacementStatus> {
  const response = await callJson("POST", "/admin/placements", {
    prefix: PREFIX,
    shards,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return response.json<PlacementStatus>();
}

/** Plans the migration with the alarm removed: the test steps it. */
async function planMigration(id: number): Promise<void> {
  const plan = await runInDurableObject(
    directory(),
    async (instance: Directory, state) => {
      const planned = await instance.migratePlacement(id);
      await state.storage.deleteAlarm();
      return planned;
    },
  );
  expect(plan.ok).toBe(true);
}

/** Steps the moves until slot 0's is in `state`. */
async function stepSlotZeroTo(state: string): Promise<void> {
  for (let step = 0; step < 60; step++) {
    const move = (await directory().status()).moves.find(
      (entry) => entry.slot === 0,
    );
    if (move?.state === state) {
      return;
    }
    await directory().stepMoves();
  }
  throw new Error(`slot 0's move never reached ${state}`);
}

async function placeAll(): Promise<PlacementStatus> {
  const made = await createPlacement();
  await planMigration(made.id);
  await finishRebalance();
  return made;
}

async function put(key: string, value: string): Promise<void> {
  const response = await call(`/kv/${encodeURIComponent(key)}`, {
    method: "PUT",
    body: value,
  });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  await response.body?.cancel();
}

async function read(key: string): Promise<string | null> {
  const response = await call(`/kv/${encodeURIComponent(key)}`);
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  expect(response.status, key).toBe(200);
  return response.text();
}

/** The Worker forgets what it learned and finds `map` in KV. */
async function useStaleMap(map: ShardMap): Promise<void> {
  clearMapCache();
  await env.SHARD_MAP.put(SHARD_MAP_KV_KEY, JSON.stringify(map));
}

async function expectRefused(
  response: Response,
  status: number,
  code: string,
): Promise<void> {
  const body = await response.text();
  expect(response.status, body).toBe(status);
  expect((JSON.parse(body) as ErrorBody).error, body).toBe(code);
}

interface BatchAnswer {
  items: { key: string; value: string }[];
  snapshots: Record<string, number>;
}

describe("one slot's keys on both sides of a placement's prefix", () => {
  const tag = tagInSlotZero("p");
  const placed = `${PREFIX}{${tag}}:a`;
  const unplaced = `{${tag}}:b`;

  it("a batch read with a stale map waits out a frozen carve, then reads each part", async () => {
    await put(placed, "1");
    await put(unplaced, "2");
    const before = await directory().getMap();
    const made = await createPlacement();
    await planMigration(made.id);
    await stepSlotZeroTo("frozen");
    await useStaleMap(before);
    // Frozen: the placed key is migrating. The shard answers that (the
    // router waits, then gives up with 503), not that the keys are apart,
    // which they are not yet, for any map.
    const frozen = await callJson("POST", "/batch/get", {
      keys: [placed, unplaced],
    });
    const frozenBody = await frozen.text();
    expect(frozen.status, frozenBody).toBe(503);
    expect((JSON.parse(frozenBody) as ErrorBody).error).toBe("unavailable");

    await finishRebalance();
    await useStaleMap(before);
    const after = await callJson("POST", "/batch/get", {
      keys: [placed, unplaced],
    });
    expect(after.status, await after.clone().text()).toBe(200);
    const answer = await after.json<BatchAnswer>();
    expect(
      Object.fromEntries(answer.items.map((item) => [item.key, item.value])),
    ).toEqual({ [placed]: "1", [unplaced]: "2" });
    // One snapshot per part: the two holders count apart.
    expect(Object.keys(answer.snapshots).sort()).toEqual(
      ["0", `0@${made.id}`].sort(),
    );
  }, 120_000);

  it("a client with no placement sees snapshots keyed by slot alone", async () => {
    await put(unplaced, "2");
    const response = await callJson("POST", "/batch/get", {
      keys: [unplaced],
    });
    const answer = await response.json<BatchAnswer>();
    expect(Object.keys(answer.snapshots)).toEqual(["0"]);
  });

  it("refuses a commit across the parts from the placement's creation", async () => {
    await createPlacement();
    // The Worker reads the map the placement's creation published.
    clearMapCache();
    const response = await callJson(
      "POST",
      "/transactions/commit",
      {
        reads: [],
        writes: [
          { key: placed, value: "1" },
          { key: unplaced, value: "2" },
        ],
      },
      { "idempotency-key": "parts-created" },
    );
    await expectRefused(response, 422, "keys_not_colocated");
    expect(await read(placed)).toBeNull();
    expect(await read(unplaced)).toBeNull();
  });

  it("refuses a mixed commit with a stale map once the carve is done, without looping", async () => {
    const before = await directory().getMap();
    await placeAll();
    await useStaleMap(before);
    const response = await callJson(
      "POST",
      "/transactions/commit",
      {
        reads: [],
        writes: [
          { key: placed, value: "1" },
          { key: unplaced, value: "2" },
        ],
      },
      { "idempotency-key": "parts-stale" },
    );
    await expectRefused(response, 422, "keys_not_colocated");
  }, 120_000);

  it("refuses the other multi-key routes across the parts", async () => {
    const made = await placeAll();
    const other = `{${tagInSlotZero("q")}}:c`;
    // Two slots, one of them mixed: a multi-slot commit.
    const otherSlot = `{${tag}x}:d`;
    expect(slotOf(otherSlot)).not.toBe(0);
    await expectRefused(
      await callJson(
        "POST",
        "/transactions/commit",
        {
          reads: [],
          writes: [
            { key: placed, value: "1" },
            { key: unplaced, value: "2" },
            { key: otherSlot, value: "3" },
          ],
        },
        { "idempotency-key": "parts-multi" },
      ),
      422,
      "keys_not_colocated",
    );
    await expectRefused(
      await callJson("POST", "/transactions/read", { keys: [placed, other] }),
      422,
      "keys_not_colocated",
    );
    await expectRefused(
      await callJson(
        "POST",
        "/changesets",
        {
          writes: [
            { key: placed, value: "1" },
            { key: unplaced, value: "2" },
          ],
        },
        { "idempotency-key": "parts-cs" },
      ),
      422,
      "keys_not_colocated",
    );
    const feed = await call(
      `/kv-changes?prefix=${encodeURIComponent(`{${tag}}:`)}`,
    );
    const { cursor } = await feed.json<{ cursor: string }>();
    await expectRefused(
      await callJson(
        "POST",
        "/kv-undo",
        { cursors: [cursor], keys: [placed, unplaced] },
        { "idempotency-key": "parts-undo" },
      ),
      422,
      "keys_not_colocated",
    );
    // A fenced write whose lease is in the other part.
    const lease = await callJson(
      "POST",
      `/leases/${encodeURIComponent(`{${tag}}`)}/acquire`,
      {
        holder: "h",
        ttlMs: 60_000,
      },
    );
    expect(lease.status, await lease.clone().text()).toBe(200);
    const { token } = await lease.json<{ token: number }>();
    const fenced = await call(`/kv/${encodeURIComponent(placed)}`, {
      method: "PUT",
      body: "fenced",
      headers: {
        "x-stratadb-fence": `${encodeURIComponent(`{${tag}}`)}=${token}`,
      },
    });
    await expectRefused(fenced, 422, "keys_not_colocated");
    // A commit of the placed part alone answers its snapshot by part.
    const alone = await callJson(
      "POST",
      "/transactions/commit",
      { reads: [], writes: [{ key: placed, value: "solo" }] },
      { "idempotency-key": "parts-alone" },
    );
    expect(alone.status, await alone.clone().text()).toBe(200);
    const { snapshots } = await alone.json<{
      snapshots: Record<string, number>;
    }>();
    expect(Object.keys(snapshots)).toEqual([`0@${made.id}`]);
  }, 120_000);
});

describe("a placement removed while an isolate holds the map that had it", () => {
  const tag = tagInSlotZero("u");
  const placed = `${PREFIX}{${tag}}:a`;
  const unplaced = `{${tag}}:b`;

  it("lets keys of both sides be used together again at once", async () => {
    const made = await createPlacement();
    // The isolate caches the map with the placement.
    clearMapCache();
    await put(unplaced, "0");
    const removed = await call(`/admin/placements/${made.id}`, {
      method: "DELETE",
    });
    expect(removed.status).toBe(200);
    await removed.body?.cancel();
    // Its cached map still splits the keys; the Directory's does not.
    const commit = await callJson(
      "POST",
      "/transactions/commit",
      {
        reads: [],
        writes: [
          { key: placed, value: "1" },
          { key: unplaced, value: "2" },
        ],
      },
      { "idempotency-key": "after-removal" },
    );
    expect(commit.status, await commit.clone().text()).toBe(200);
    await commit.body?.cancel();
    const together = await callJson("POST", "/transactions/read", {
      keys: [placed, unplaced],
    });
    expect(together.status, await together.clone().text()).toBe(200);
    await together.body?.cancel();
  });

  it("still refuses them while the placement exists", async () => {
    await createPlacement();
    clearMapCache();
    await put(unplaced, "0");
    await expectRefused(
      await callJson("POST", "/transactions/read", {
        keys: [placed, unplaced],
      }),
      422,
      "keys_not_colocated",
    );
  });
});

describe("publishing the map", () => {
  it("never leaves KV with an older map than the one recorded as published", async () => {
    await runInDurableObject(directory(), async (instance: Directory) => {
      const realEnv: unknown = Reflect.get(instance, "env");
      if (typeof realEnv !== "object" || realEnv === null) {
        throw new Error("the Directory has no env");
      }
      const kv = env.SHARD_MAP;
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reached = (): void => undefined;
      const firstPut = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let holding = true;
      // The write of the map with the first placement only (not yet the
      // second) is slow; the others are not.
      const slowFirst = {
        get: kv.get.bind(kv),
        put: async (key: string, value: string) => {
          if (holding && value.includes('"acme/"')) {
            holding = false;
            reached();
            await held;
          }
          return kv.put(key, value);
        },
      };
      Reflect.set(instance, "env", { ...realEnv, SHARD_MAP: slowFirst });
      try {
        const first = instance.createPlacement("acme/", 1);
        await firstPut;
        const second = instance.createPlacement("beta/", 1);
        // Let the second go as far as it can before the first's write ends.
        for (let turn = 0; turn < 50; turn++) {
          await Promise.resolve();
        }
        release();
        expect((await first).ok).toBe(true);
        expect((await second).ok).toBe(true);
      } finally {
        Reflect.set(instance, "env", realEnv);
      }
    });
    const published = await env.SHARD_MAP.get<ShardMap>(
      SHARD_MAP_KV_KEY,
      "json",
    );
    const current = await directory().getMap();
    expect(published?.version).toBe(current.version);
    expect(published).toEqual(current);
  });
});

describe("a placement move aborted with its target unreachable", () => {
  it("clears the backoffs of the target's moves once it gives up on it", async () => {
    const made = await createPlacement();
    await planMigration(made.id);
    await stepSlotZeroTo("frozen");
    // Aborted without the alarm that would carry it out, which would take
    // some of the steps counted here.
    const aborted = await runInDurableObject(
      directory(),
      async (instance: Directory, state) => {
        const answer = await instance.abortPlacementMigration(made.id);
        await state.storage.deleteAlarm();
        return answer.ok;
      },
    );
    expect(aborted).toBe(true);
    const target = placementShardName(made.id, 1, 0);
    await runInDurableObject(directory(), (instance: Directory) => {
      const callShard: unknown = Reflect.get(instance, "callShard");
      if (typeof callShard !== "function") {
        throw new Error("the Directory has no callShard");
      }
      Reflect.set(instance, "callShard", (shard: string, run: unknown) =>
        shard === target
          ? Promise.reject(new Error(`${target} is unreachable`))
          : Reflect.apply(callShard, instance, [shard, run]),
      );
    });
    try {
      for (let attempt = 0; attempt < ABORT_TARGET_MAX_FAILURES; attempt++) {
        const failure = await runInDurableObject(
          directory(),
          (instance: Directory) =>
            instance.stepMoves().then(
              () => null,
              (error: unknown) => String(error),
            ),
        );
        expect(failure).toContain("is unreachable");
      }
      // The last failure gave up on the target: no move of it waits.
      const backoffs = await runInDurableObject(
        directory(),
        (instance: Directory) => {
          const map: unknown = Reflect.get(instance, "moveBackoffs");
          return map instanceof Map ? map.size : -1;
        },
      );
      expect(backoffs).toBe(0);
    } finally {
      await runInDurableObject(directory(), (instance: Directory) => {
        Reflect.deleteProperty(instance, "callShard");
      });
    }
    await finishRebalance();
    expect((await directory().status()).moves).toEqual([]);
  }, 120_000);
});

describe("across a carve", () => {
  it("a vector hit checked on the shard that gave the key up is stale_map, not dropped", async () => {
    const key = `${PREFIX}{${tagInSlotZero("v")}}:doc`;
    await put(key, "text");
    const before = await directory().getMap();
    await placeAll();
    const checked = await shardStub(ownerOfSlot(before, 0)).searchCheck({
      keys: [key],
      prefixes: [PREFIX],
    });
    expect(checked.ok).toBe(false);
    expect(!checked.ok && checked.error.code).toBe("stale_map");
  }, 120_000);

  it("a lease and a queue under the prefix keep their state", async () => {
    const leaseName = `${PREFIX}{${tagInSlotZero("l")}}`;
    const queueName = `${PREFIX}{${tagInSlotZero("w")}}`;
    const acquired = await callJson(
      "POST",
      `/leases/${encodeURIComponent(leaseName)}/acquire`,
      { holder: "h", ttlMs: 600_000 },
    );
    expect(acquired.status, await acquired.clone().text()).toBe(200);
    const { token } = await acquired.json<{ token: number }>();
    for (const n of [0, 1]) {
      const enqueued = await callJson(
        "POST",
        `/queues/${encodeURIComponent(queueName)}/items`,
        { value: `item-${n}` },
        { "idempotency-key": `carve-item-${n}` },
      );
      expect(enqueued.status, await enqueued.clone().text()).toBeLessThan(300);
      await enqueued.body?.cancel();
    }
    await placeAll();
    // The holder renews with its token, on the placement's shard.
    const renewed = await callJson(
      "POST",
      `/leases/${encodeURIComponent(leaseName)}/renew`,
      { token, ttlMs: 600_000 },
    );
    expect(renewed.status, await renewed.clone().text()).toBe(200);
    await renewed.body?.cancel();
    // Another holder is still refused.
    const taken = await callJson(
      "POST",
      `/leases/${encodeURIComponent(leaseName)}/acquire`,
      { holder: "other", ttlMs: 600_000 },
    );
    expect(taken.status).toBe(409);
    await taken.body?.cancel();
    // A retried enqueue is still recognised, and both items are claimed.
    const retried = await callJson(
      "POST",
      `/queues/${encodeURIComponent(queueName)}/items`,
      { value: "item-0" },
      { "idempotency-key": "carve-item-0" },
    );
    expect(retried.headers.get("idempotent-replayed")).toBe("true");
    await retried.body?.cancel();
    const claimed = await callJson(
      "POST",
      `/queues/${encodeURIComponent(queueName)}/claim`,
      { max: 10, visibilityTimeoutMs: 60_000 },
    );
    expect(claimed.status, await claimed.clone().text()).toBe(200);
    const { items } = await claimed.json<{ items: { value: string }[] }>();
    expect(items.map((item) => item.value).sort()).toEqual([
      "item-0",
      "item-1",
    ]);
  }, 120_000);

  it("the change feed of a placed prefix goes on from a cursor taken before", async () => {
    const prefix = `${PREFIX}{${tagInSlotZero("f")}}:`;
    const feed = (cursor?: string) =>
      call(
        `/kv-changes?prefix=${encodeURIComponent(prefix)}${
          cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`
        }`,
      );
    await put(`${prefix}a`, "1");
    const { cursor } = await (await feed()).json<{ cursor: string }>();
    await put(`${prefix}b`, "2");
    await placeAll();
    await put(`${prefix}c`, "3");
    await put(`${prefix}a`, "4");
    const changes: { key: string; value?: string; version: number }[] = [];
    let next = cursor;
    for (let page = 0; page < 10; page++) {
      const response = await feed(next);
      expect(response.status, await response.clone().text()).toBe(200);
      const body = await response.json<{
        changes: { key: string; value?: string; version: number }[];
        cursor: string;
        more: boolean;
      }>();
      changes.push(...body.changes);
      next = body.cursor;
      if (!body.more) {
        break;
      }
    }
    expect(changes.map((change) => [change.key, change.value])).toEqual([
      [`${prefix}b`, "2"],
      [`${prefix}c`, "3"],
      [`${prefix}a`, "4"],
    ]);
    // Versions keep increasing across the carve.
    const versions = changes.map((change) => change.version);
    expect([...versions].sort((a, b) => a - b)).toEqual(versions);
    expect(new Set(versions).size).toBe(versions.length);
  }, 120_000);

  it("a paged listing with its snapshot pages on across the carve", async () => {
    const prefix = `${PREFIX}{${tagInSlotZero("s")}}:`;
    for (const name of ["a", "b", "c", "d"]) {
      await put(`${prefix}${name}`, `v-${name}`);
    }
    const first = await call(
      `/kv?prefix=${encodeURIComponent(prefix)}&limit=2`,
    );
    expect(first.status).toBe(200);
    const page = await first.json<{
      snapshot: number;
      items: { key: string }[];
      next: string | null;
    }>();
    expect(page.next).not.toBeNull();
    await placeAll();
    // A write after the snapshot is not seen by the pages that follow.
    await put(`${prefix}e`, "late");
    const keys = page.items.map((item) => item.key);
    let after = page.next;
    for (let n = 0; after !== null && n < 10; n++) {
      const response = await call(
        `/kv?prefix=${encodeURIComponent(prefix)}&limit=2&after=${encodeURIComponent(after)}&snapshot=${page.snapshot}`,
      );
      expect(response.status, await response.clone().text()).toBe(200);
      const body = await response.json<{
        items: { key: string }[];
        next: string | null;
      }>();
      keys.push(...body.items.map((item) => item.key));
      after = body.next;
    }
    expect(keys).toEqual(["a", "b", "c", "d"].map((name) => prefix + name));
  }, 120_000);

  it("a large value reads back from the placement's shard", async () => {
    const key = `${PREFIX}{${tagInSlotZero("r")}}:big`;
    const value = "x".repeat(70_000);
    await put(key, value);
    await placeAll();
    expect(await read(key)).toBe(value);
    await put(key, `${value}y`);
    expect(await read(key)).toBe(`${value}y`);
  }, 120_000);
});
