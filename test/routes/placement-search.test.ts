/**
 * A placed tenant's search and restore (docs/architecture.md, "Tenant
 * placement"): a search scoped to a placed prefix asks only the
 * placement's shards, which hold no other tenant's keys, so nothing in
 * it, its time included, depends on another tenant's data (THREAT-MODEL.md
 * I61, N14); and a placed tenant's keys are restored from a restored
 * copy of the placement's shard into the shard that serves them.
 */
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Directory } from "../../src/directory/directory";
import type { PlacementStatus } from "../../src/directory/placements";
import type { RestoreKeysReport } from "../../src/operator/restore-keys";
import { Shard } from "../../src/shard/shard";
import { clearClientCache } from "../../src/worker/clients";
import { clearSearchCoverageCache } from "../../src/worker/search-coverage";
import { placementShardName } from "../../src/cluster/shard-map";
import {
  allShardNames,
  directory,
  finishRebalance,
  resetCluster,
  shardStub,
} from "../support/cluster";
import { call, callAnonymous, callJson, unique } from "../support/helpers";
import { instantBetween, runtimeNow } from "../support/clock";

beforeEach(async () => {
  await resetCluster();
  clearClientCache();
  clearSearchCoverageCache();
});

const PLACED = "acme/";
const OTHER = "beta/";

async function putKey(key: string, value: string): Promise<void> {
  const response = await call(`/kv/${encodeURIComponent(key)}`, {
    method: "PUT",
    body: value,
  });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  await response.body?.cancel();
}

async function read(key: string): Promise<string | null> {
  const response = await call(`/kv/${encodeURIComponent(key)}`);
  if (response.status !== 200) {
    await response.body?.cancel();
    return null;
  }
  return response.text();
}

async function enableSearch(prefix: string): Promise<void> {
  const response = await callJson(
    "PUT",
    `/admin/search/${prefix.split("/").map(encodeURIComponent).join("/")}`,
    {},
  );
  expect(response.status, await response.clone().text()).toBe(200);
  await response.body?.cancel();
}

/** Places PLACED on one shard and moves all its keys there. */
async function place(): Promise<PlacementStatus> {
  const response = await callJson("POST", "/admin/placements", {
    prefix: PLACED,
    shards: 1,
  });
  expect(response.status).toBe(201);
  const made = await response.json<PlacementStatus>();
  await runInDurableObject(directory(), async (instance: Directory, state) => {
    await instance.migratePlacement(made.id);
    await state.storage.deleteAlarm();
  });
  await finishRebalance();
  return made;
}

/** Runs every shard's feeds (the search index) until none has work. */
async function indexAll(extra: readonly string[]): Promise<void> {
  for (let round = 0; round < 20; round++) {
    let busy = false;
    for (const name of [...allShardNames(), ...extra]) {
      // semguard: -typescript/no-await-in-loop -- shards one at a time keeps the test's order plain
      const more = await runInDurableObject(
        shardStub(name),
        async (instance: Shard) => {
          await instance["runFeeds"]();
          return instance["feedWakeAt"](runtimeNow()) !== null;
        },
      );
      busy ||= more;
    }
    if (!busy) {
      return;
    }
  }
  throw new Error("the index did not settle");
}

async function createClient(scope: unknown): Promise<string> {
  const response = await callJson("POST", "/admin/clients", {
    name: unique("plc").toLowerCase().slice(0, 32),
    scope,
  });
  expect(response.status).toBe(201);
  return (await response.json<{ token: string }>()).token;
}

async function searchAs(
  token: string,
  body: Record<string, unknown>,
): Promise<{ results: { key: string }[] }> {
  const response = await callAnonymous("/search", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json();
}

/** The names of the shards searchText runs on while `run` runs. */
async function shardsSearched(run: () => Promise<unknown>): Promise<string[]> {
  const asked: string[] = [];
  const original = Shard.prototype.searchText;
  const spy = vi
    .spyOn(Shard.prototype, "searchText")
    .mockImplementation(function (this: Shard, request) {
      asked.push(this["ctx"].id.name ?? "?");
      return original.call(this, request);
    });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return [...new Set(asked)].sort();
}

/**
 * The names of the shards that ran a full-text MATCH while `run` ran:
 * the statement whose time depends on what the shard's index holds.
 */
async function shardsMatched(
  names: readonly string[],
  run: () => Promise<unknown>,
): Promise<string[]> {
  const byStorage = new Map<unknown, string>();
  let prototype: Record<string, unknown> | null = null;
  for (const name of names) {
    await runInDurableObject(shardStub(name), (_instance: Shard, state) => {
      byStorage.set(state.storage.sql, name);
      prototype = Object.getPrototypeOf(state.storage.sql) as Record<
        string,
        unknown
      >;
    });
  }
  if (prototype === null) {
    throw new Error("no shard");
  }
  const target: Record<string, unknown> = prototype;
  const original = target["exec"] as (...args: unknown[]) => unknown;
  const matched: string[] = [];
  // As test/support/cost.ts counts statements: the prototype's method,
  // wrapped for the time of `run` only.
  target["exec"] = function (this: object, ...args: unknown[]): unknown {
    if (typeof args[0] === "string" && args[0].includes("MATCH")) {
      matched.push(byStorage.get(this) ?? "?");
    }
    return original.apply(this, args);
  };
  try {
    await run();
  } finally {
    target["exec"] = original;
  }
  return [...new Set(matched)].sort();
}

describe("search of a placed tenant", () => {
  it("asks only the placement's shards, and finds only its keys", async () => {
    await enableSearch(PLACED);
    await enableSearch(OTHER);
    for (let index = 0; index < 8; index++) {
      await putKey(`${PLACED}doc-${index}`, `quarterly report ${index}`);
      await putKey(`${OTHER}doc-${index}`, `quarterly report ${index}`);
    }
    const made = await place();
    const placedShard = placementShardName(made.id, 1, 0);
    await indexAll([placedShard]);

    const tenant = await createClient({ keys: [PLACED] });
    const other = await createClient({ keys: [OTHER] });
    const everyShard = [...allShardNames(), placedShard];
    // A Worker whose map predates the placement asks the shards of the
    // map first; they answer without matching (the tenant's keys left
    // every slot they serve) and send it to the placement's shard.
    let found: { results: { key: string }[] } = { results: [] };
    const matchedStale = await shardsMatched(everyShard, async () => {
      found = await searchAs(tenant, { query: "quarterly", limit: 20 });
    });
    expect(matchedStale).toEqual([placedShard]);
    expect(found.results).toHaveLength(8);
    // With the map it learned, the search asks only the placement's shard.
    // Timing-independent: the search never ran on a shard that holds
    // another tenant's keys.
    const asked = await shardsSearched(async () => {
      found = await searchAs(tenant, { query: "quarterly", limit: 20 });
    });
    expect(asked).toEqual([placedShard]);
    expect(found.results).toHaveLength(8);
    expect(found.results.every((hit) => hit.key.startsWith(PLACED))).toBe(true);
    // The placement's shard holds nothing else to match.
    const foreign = await runInDurableObject(
      shardStub(placedShard),
      (_instance: Shard, state) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM kv_versions WHERE key NOT LIKE 'acme/%'",
          )
          .one().n,
    );
    expect(foreign).toBe(0);

    // The other tenant, not placed, is asked of the shards of the map,
    // never of the placement's.
    let theirs: { results: { key: string }[] } = { results: [] };
    const askedOther = await shardsSearched(async () => {
      theirs = await searchAs(other, { query: "quarterly", limit: 20 });
    });
    expect(askedOther).not.toContain(placedShard);
    expect(theirs.results).toHaveLength(8);
    expect(theirs.results.every((hit) => hit.key.startsWith(OTHER))).toBe(true);
    // An unscoped search spans both, each key once.
    const everyone = await searchAs(
      // The admin's data token: no scope.
      (await import("cloudflare:workers")).env.API_TOKEN,
      { query: "quarterly", limit: 50 },
    );
    expect(everyone.results).toHaveLength(16);
  }, 180_000);
});

describe("restoring a placed tenant", () => {
  it("restores keys from a copy of the placement's shard into it", async () => {
    const made = await place();
    const placedShard = placementShardName(made.id, 1, 0);
    const key = `${PLACED}restore-me`;
    await putKey(key, "good");
    await shardStub(placedShard).flushLog();
    const time = await instantBetween();
    await putKey(key, "bad");
    // A restored copy of the placement's shard, as of before the mistake.
    const copy = `${placedShard}-copy`;
    const restored = await callJson("POST", `/admin/shards/${copy}/restore`, {
      from: placedShard,
      time,
    });
    expect(restored.status, await restored.clone().text()).toBe(200);
    await restored.body?.cancel();
    const response = await callJson("POST", "/admin/restore-keys", {
      from: copy,
      keys: [key],
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const report = await response.json<RestoreKeysReport>();
    expect(report.results).toEqual([{ key, action: "write" }]);
    expect(await read(key)).toBe("good");
    // Written where the placement serves it.
    const rows = await runInDurableObject(
      shardStub(placedShard),
      (_instance: Shard, state) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM kv_versions WHERE key = ?",
            key,
          )
          .one().n,
    );
    expect(rows).toBe(3);
  }, 180_000);
});
