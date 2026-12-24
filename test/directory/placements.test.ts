/**
 * Tenant placement (src/directory/placements.ts, src/shard/placement-carve.ts):
 * the operator routes, the migration of a prefix's keys onto shards of
 * their own under concurrent writes, its abort, routing with a stale map,
 * the guards that keep a placed key on one shard, and a rebalance that
 * carries a slot's carves along.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { Directory } from "../../src/directory/directory";
import type {
  PlacementMigration,
  PlacementStatus,
} from "../../src/directory/placements";
import type { Result } from "../../src/core/errors";
import { clearMapCache } from "../../src/cluster/router";
import {
  ownerOfKey,
  ownerOfSlot,
  parseShardMap,
  NONE_PLACED,
  placementShardName,
  SHARD_MAP_KV_KEY,
  type ShardMap,
} from "../../src/cluster/shard-map";
import { SLOT_COUNT, slotOf } from "../../src/slots/partition";
import { MAX_VALUE_BYTES } from "../../src/core/validation";
import type { Shard } from "../../src/shard/shard";
import {
  directory,
  finishRebalance,
  planRebalance,
  resetCluster,
  shardStub,
} from "../support/cluster";
import {
  call,
  callAnonymous,
  callJson,
  seededRandom,
  unique,
  type ErrorBody,
} from "../support/helpers";
import {
  HistoryRecorder,
  isLinearizable,
  type Operation,
} from "../support/linearizability";
import { alarmRunByHand, runtimeNow } from "../support/clock";
import {
  clearSuspensionCache,
  rememberFreeForTests,
} from "../../src/worker/gate";
import { clearClientCache } from "../../src/worker/clients";

beforeEach(resetCluster);

const PREFIX = "acme/";

/** Makes a placement through the operator route. */
async function createPlacement(
  prefix = PREFIX,
  shards = 2,
): Promise<PlacementStatus> {
  const response = await callJson("POST", "/admin/placements", {
    prefix,
    shards,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return response.json<PlacementStatus>();
}

/** Plans a migration and removes the alarm, so the test steps it. */
function planMigration(id: number): Promise<Result<PlacementMigration>> {
  return runInDurableObject(directory(), async (instance: Directory, state) => {
    const plan = await instance.migratePlacement(id);
    await state.storage.deleteAlarm();
    return plan;
  });
}

async function placementStatus(id: number): Promise<PlacementStatus> {
  const response = await call(`/admin/placements/${id}`);
  expect(response.status).toBe(200);
  return response.json<PlacementStatus>();
}

async function put(key: string, value: string): Promise<number> {
  const response = await call(`/kv/${encodeURIComponent(key)}`, {
    method: "PUT",
    body: value,
  });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  await response.body?.cancel();
  return response.status;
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

/** Keys under the placement and outside it, written through the Worker. */
async function writeTenants(count: number): Promise<Map<string, string>> {
  const written = new Map<string, string>();
  for (let index = 0; index < count; index++) {
    for (const key of [`${PREFIX}k${index}`, `other/k${index}`]) {
      await put(key, `v-${key}`);
      written.set(key, `v-${key}`);
    }
  }
  return written;
}

/** Every version row of `key` a shard holds. */
function rowsOf(shard: string, key: string): Promise<number> {
  return runInDurableObject(
    shardStub(shard),
    (_instance: Shard, state) =>
      state.storage.sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM kv_versions WHERE key = ?",
          key,
        )
        .one().n,
  );
}

async function authoritativeMap(): Promise<ShardMap> {
  return directory().getMap();
}

describe("with no placement", () => {
  it("routes every key by its slot alone, and the map has no placements", async () => {
    const map = await authoritativeMap();
    expect(map.placements).toBeUndefined();
    const random = seededRandom(7);
    for (let index = 0; index < 500; index++) {
      const key = `k${Math.floor(random() * 1e9)}`;
      expect(ownerOfKey(map, key)).toBe(ownerOfSlot(map, slotOf(key)));
    }
    const published = parseShardMap(
      await env.SHARD_MAP.get(SHARD_MAP_KV_KEY, "json"),
    );
    expect(published).not.toBeNull();
    expect(published?.placements).toBeUndefined();
  });
});

describe("the operator routes", () => {
  it("are refused to a data token, and to no token", async () => {
    for (const [method, path] of [
      ["GET", "/admin/placements"],
      ["POST", "/admin/placements"],
      ["GET", "/admin/placements/1"],
      ["DELETE", "/admin/placements/1"],
      ["POST", "/admin/placements/1/migrate"],
      ["DELETE", "/admin/placements/1/migrate"],
    ] as const) {
      const asData = await callAnonymous(path, {
        method,
        headers: { authorization: `Bearer ${env.API_TOKEN}` },
      });
      // The admin token only: a data token is not one (I2, I11).
      expect(asData.status, `${method} ${path}`).toBe(401);
      await asData.body?.cancel();
      const anonymous = await callAnonymous(path, { method });
      expect(anonymous.status, `${method} ${path}`).toBe(401);
      await anonymous.body?.cancel();
    }
    expect((await authoritativeMap()).placements).toBeUndefined();
  });

  it("make, list and remove a placement; nothing moves until asked", async () => {
    const made = await createPlacement(PREFIX, 3);
    expect(made).toMatchObject({
      prefix: PREFIX,
      shardCount: 3,
      slotsPlaced: 0,
      state: "created",
      shards: [0, 1, 2].map((n) => placementShardName(made.id, 3, n)),
    });
    // A retried request answers the same placement.
    expect((await createPlacement(PREFIX, 3)).id).toBe(made.id);
    const list = await call("/admin/placements");
    expect(
      (await list.json<{ placements: PlacementStatus[] }>()).placements,
    ).toHaveLength(1);
    const map = await authoritativeMap();
    // Compact: the prefix, the id and the shard count, and a bit per
    // slot placed (the shards' names follow from them).
    expect(map.placements).toEqual([
      { id: made.id, prefix: PREFIX, shards: 3, placed: NONE_PLACED },
    ]);
    // Routing is unchanged until keys move.
    expect(ownerOfKey(map, `${PREFIX}x`)).toBe(
      ownerOfSlot(map, slotOf(`${PREFIX}x`)),
    );
    const removed = await call(`/admin/placements/${made.id}`, {
      method: "DELETE",
    });
    expect(removed.status).toBe(200);
    await removed.body?.cancel();
    expect((await authoritativeMap()).placements).toBeUndefined();
    const gone = await call(`/admin/placements/${made.id}`);
    expect(gone.status).toBe(404);
    await gone.body?.cancel();
  });

  it("refuse a prefix that nests with another, or names a hash tag", async () => {
    await createPlacement("acme/", 1);
    for (const prefix of ["acme/eu/", "acm", "{acme}/", ""]) {
      const response = await callJson("POST", "/admin/placements", {
        prefix,
        shards: 1,
      });
      expect(response.status, prefix).toBe(400);
      await response.body?.cancel();
    }
    const bad = await call("/admin/placements/x1");
    expect(bad.status).toBe(400);
    await bad.body?.cancel();
  });
});

describe("migrating a placement", () => {
  it("moves the prefix's keys, and only them, to the placement's shards", async () => {
    const written = await writeTenants(12);
    const made = await createPlacement(PREFIX, 2);
    const plan = await planMigration(made.id);
    expect(plan.ok && plan.value.moves).toBe(SLOT_COUNT);
    expect((await placementStatus(made.id)).state).toBe("migrating");
    await finishRebalance();

    const status = await placementStatus(made.id);
    expect(status).toMatchObject({ slotsPlaced: SLOT_COUNT, state: "placed" });
    const map = await authoritativeMap();
    for (const [key, value] of written) {
      expect(await read(key), key).toBe(value);
      const slot = slotOf(key);
      if (key.startsWith(PREFIX)) {
        const placed = placementShardName(made.id, 2, slot);
        expect(ownerOfKey(map, key)).toBe(placed);
        expect(await rowsOf(placed, key), key).toBeGreaterThan(0);
        // Gone from the slot's owner.
        expect(await rowsOf(ownerOfSlot(map, slot), key), key).toBe(0);
      } else {
        expect(ownerOfKey(map, key)).toBe(ownerOfSlot(map, slot));
      }
    }
    // Keys written after the move go to the placement's shards.
    await put(`${PREFIX}new`, "fresh");
    expect(await read(`${PREFIX}new`)).toBe("fresh");
    expect(
      await rowsOf(
        placementShardName(made.id, 2, slotOf(`${PREFIX}new`)),
        `${PREFIX}new`,
      ),
    ).toBe(1);
    // The audit sees one owner per slot and per placement.
    const audit = await call("/admin/audit");
    const report = await audit.json<{
      consistent: boolean;
      doublyOwnedSlots: number[];
      misplacedSlots: number[];
    }>();
    expect(report.doublyOwnedSlots).toEqual([]);
    expect(report.misplacedSlots).toEqual([]);
    expect(report.consistent).toBe(true);
  }, 120_000);

  it("refuses a rebalance while it runs, and a second migration of another placement", async () => {
    const first = await createPlacement("acme/", 1);
    const second = await createPlacement("beta/", 1);
    await planMigration(first.id);
    const rebalance = await callJson("POST", "/admin/rebalance", {
      shardCount: 5,
    });
    expect(rebalance.status).toBe(409);
    await rebalance.body?.cancel();
    const other = await call(`/admin/placements/${second.id}/migrate`, {
      method: "POST",
    });
    expect(other.status).toBe(409);
    await other.body?.cancel();
    // A placement with moves under way cannot be removed.
    const removal = await call(`/admin/placements/${first.id}`, {
      method: "DELETE",
    });
    expect(removal.status).toBe(409);
    await removal.body?.cancel();
  });

  it("stays linearizable for a placed key written and read throughout its move", async () => {
    // A key in a low slot: its move is among the first.
    let key = "";
    for (let index = 0; key === ""; index++) {
      const candidate = `${PREFIX}register-${index}`;
      if (slotOf(candidate) < 3) {
        key = candidate;
      }
    }
    const made = await createPlacement(PREFIX, 1);
    await planMigration(made.id);
    const recorder = new HistoryRecorder();
    const random = seededRandom(11);
    let counter = 0;
    let moving = true;
    const path = `/kv/${encodeURIComponent(key)}`;
    async function client(): Promise<void> {
      while (moving) {
        const invokedAt = recorder.tick();
        if (random() < 0.5) {
          counter += 1;
          const value = `v${counter}`;
          const response = await call(path, { method: "PUT", body: value });
          await response.body?.cancel();
          if (response.status < 300) {
            recorder.record({
              kind: "write",
              value,
              invokedAt,
              returnedAt: recorder.tick(),
            });
          } else if (response.status >= 500) {
            // Its outcome is unknown: it may or may not have applied.
            recorder.record({
              kind: "write",
              value,
              invokedAt,
              returnedAt: null,
            });
          }
          // A 4xx is a refusal: nothing was written.
        } else {
          const response = await call(path);
          const body = await response.text();
          if (response.status === 200 || response.status === 404) {
            recorder.record({
              kind: "read",
              value: response.status === 404 ? null : body,
              invokedAt,
              returnedAt: recorder.tick(),
            });
          }
        }
      }
    }
    async function stepThroughTheKeysSlot(): Promise<void> {
      const slot = slotOf(key);
      for (;;) {
        const moves = (await directory().status()).moves;
        if (!moves.some((move) => move.slot === slot)) {
          break;
        }
        await directory().stepMoves();
      }
      moving = false;
    }
    await Promise.all([client(), client(), client(), stepThroughTheKeysSlot()]);
    // A read once everything settled, from the placement's shard, is part
    // of the history the checker judges.
    const map = await authoritativeMap();
    expect(ownerOfKey(map, key)).toBe(placementShardName(made.id, 1, 0));
    const invokedAt = recorder.tick();
    const final = await read(key);
    recorder.record({
      kind: "read",
      value: final,
      invokedAt,
      returnedAt: recorder.tick(),
    });
    const history: Operation[] = recorder.operations;
    expect(
      history.filter((op) => op.kind === "write" && op.returnedAt !== null)
        .length,
    ).toBeGreaterThan(3);
    expect(isLinearizable(history)).toBe(true);
  }, 120_000);

  it("aborts: the keys are served where they were, and the placement can go", async () => {
    const written = await writeTenants(6);
    const made = await createPlacement(PREFIX, 1);
    await planMigration(made.id);
    // Some moves commit, some are frozen or copying when the abort comes.
    for (let step = 0; step < 40; step++) {
      await directory().stepMoves();
    }
    const abort = await call(`/admin/placements/${made.id}/migrate`, {
      method: "DELETE",
    });
    expect(abort.status).toBe(202);
    await abort.body?.cancel();
    expect((await placementStatus(made.id)).state).toMatch(
      /aborting|migrating/,
    );
    await finishRebalance();
    const status = await placementStatus(made.id);
    expect(status.slotsPlaced).toBeLessThan(SLOT_COUNT);
    expect(status.state).toMatch(/partial|created/);
    expect(status.moves).toEqual({});
    // Every key reads back, placed or not, and takes writes.
    for (const [key, value] of written) {
      expect(await read(key), key).toBe(value);
      await put(key, `${value}+`);
      expect(await read(key), key).toBe(`${value}+`);
    }
    // No slot is held by two shards for the prefix.
    const map = await authoritativeMap();
    for (const key of written.keys()) {
      if (!key.startsWith(PREFIX)) {
        continue;
      }
      const holders = [
        ownerOfSlot(map, slotOf(key)),
        placementShardName(made.id, 1, 0),
      ];
      let rows = 0;
      for (const holder of holders) {
        rows += (await rowsOf(holder, key)) > 0 ? 1 : 0;
      }
      expect(rows, key).toBe(1);
    }
    // Migrating again finishes the rest.
    await planMigration(made.id);
    await finishRebalance();
    expect((await placementStatus(made.id)).state).toBe("placed");
    for (const [key, value] of written) {
      expect(await read(key), key).toBe(`${value}+`);
    }
  }, 180_000);
});

describe("a placed prefix", () => {
  async function placeAll(shards = 1): Promise<PlacementStatus> {
    const made = await createPlacement(PREFIX, shards);
    await planMigration(made.id);
    await finishRebalance();
    return placementStatus(made.id);
  }

  it("keeps a placed large value's object when another shard's trash names it", async () => {
    const placed = await placeAll();
    const key = `${PREFIX}large`;
    await put(key, "L".repeat(MAX_VALUE_BYTES * 2));
    const shard = placementShardName(placed.id, 1, 0);
    const blob = await runInDurableObject(
      shardStub(shard),
      (_instance: Shard, state) =>
        state.storage.sql
          .exec<{
            blob: string;
          }>(
            "SELECT blob FROM kv_versions WHERE key = ? AND blob IS NOT NULL",
            key,
          )
          .one().blob,
    );
    // A slot's owner whose trash names the same object (as after a carve
    // of a version that referred to it): its sweep must ask the
    // placement's shard too, which still refers to it.
    const owner = ownerOfSlot(await authoritativeMap(), 0);
    const trash = shardStub(owner);
    await runInDurableObject(trash, async (instance: Shard, state) => {
      state.storage.sql.exec(
        "INSERT INTO blob_trash (blob, delete_after) VALUES (?, 0)",
        blob,
      );
      instance["blobRetryAt"] = 0;
      await state.storage.setAlarm(alarmRunByHand());
    });
    await runDurableObjectAlarm(trash);
    const left = await runInDurableObject(trash, (_instance: Shard, state) =>
      state.storage.sql.exec("SELECT 1 FROM blob_trash").toArray(),
    );
    expect(left).toEqual([]);
    expect(await read(key)).toBe("L".repeat(MAX_VALUE_BYTES * 2));
  }, 120_000);

  it("routes a write sent with a stale map to its placement's shard", async () => {
    await put(`${PREFIX}stale`, "before");
    const before = await authoritativeMap();
    const placed = await placeAll();
    // The Worker forgets what it learned and finds the old map in KV.
    clearMapCache();
    await env.SHARD_MAP.put(SHARD_MAP_KV_KEY, JSON.stringify(before));
    await put(`${PREFIX}stale`, "after");
    expect(await read(`${PREFIX}stale`)).toBe("after");
    const shard = placementShardName(placed.id, 1, 0);
    expect(await rowsOf(shard, `${PREFIX}stale`)).toBe(2);
    // The slot's owner refuses the key itself, whatever map is used.
    const owner = ownerOfSlot(before, slotOf(`${PREFIX}stale`));
    const refused = await shardStub(owner).readLatest(`${PREFIX}stale`, null);
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error.code).toBe("stale_map");
  }, 120_000);

  it("refuses a transaction mixing placed and other keys of one slot", async () => {
    await placeAll();
    // Two keys of one slot, one under the prefix: same hash tag.
    const response = await callJson(
      "POST",
      "/transactions/commit",
      {
        reads: [],
        writes: [
          { key: `${PREFIX}{t1}:a`, value: "1" },
          { key: `{t1}:b`, value: "2" },
        ],
      },
      { "idempotency-key": "mixed-1" },
    );
    expect(response.status).toBe(422);
    expect((await response.json<ErrorBody>()).error).toBe("keys_not_colocated");
    // Each alone is fine.
    await put(`${PREFIX}{t1}:a`, "1");
    await put(`{t1}:b`, "2");
  }, 120_000);

  it("is refused by storage on the shard that gave it up, whatever code writes", async () => {
    const before = await authoritativeMap();
    const made = await placeAll();
    const key = `${PREFIX}guarded`;
    const owner = ownerOfSlot(before, slotOf(key));
    await expect(
      runInDurableObject(shardStub(owner), (_instance: Shard, state) => {
        state.storage.sql.exec(
          `INSERT INTO kv_versions (key, seq, slot, value, written_at)
           VALUES (?, 1, ?, 'x', 0)`,
          key,
          slotOf(key),
        );
      }),
    ).rejects.toThrow(/not this shard's to write/);
    // Other keys of the slot are written as before.
    await runInDurableObject(shardStub(owner), (_instance: Shard, state) => {
      state.storage.sql.exec(
        `INSERT INTO kv_versions (key, seq, slot, value, written_at)
         VALUES (?, 999999, ?, 'x', 0)`,
        `other-${key}`,
        slotOf(key),
      );
    });
    // And the placement's shard takes only the placement's keys.
    const placed = placementShardName(made.id, 1, slotOf(key));
    await expect(
      runInDurableObject(shardStub(placed), (_instance: Shard, state) => {
        state.storage.sql.exec(
          `INSERT INTO kv_versions (key, seq, slot, value, written_at)
           VALUES (?, 1, ?, 'x', 0)`,
          `other-${key}`,
          slotOf(key),
        );
      }),
    ).rejects.toThrow(/not this shard's to write/);
    await runInDurableObject(shardStub(placed), (_instance: Shard, state) => {
      state.storage.sql.exec(
        `INSERT INTO kv_versions (key, seq, slot, value, written_at)
         VALUES (?, 999999, ?, 'x', 0)`,
        key,
        slotOf(key),
      );
    });
  }, 120_000);

  it("keeps its carves through a rebalance of the slots", async () => {
    const written = await writeTenants(6);
    const placed = await placeAll();
    const rebalance = await planRebalance(6);
    expect(rebalance.ok).toBe(true);
    await finishRebalance();
    const map = await authoritativeMap();
    for (const [key, value] of written) {
      expect(await read(key), key).toBe(value);
    }
    // Every new owner of a slot refuses the placed keys of it.
    for (const key of written.keys()) {
      if (!key.startsWith(PREFIX)) {
        continue;
      }
      const owner = ownerOfSlot(map, slotOf(key));
      expect(owner).not.toBe(placementShardName(placed.id, 1, 0));
      const refused = await shardStub(owner).readLatest(key, null);
      expect(!refused.ok && refused.error.code, key).toBe("stale_map");
    }
  }, 180_000);

  it("carries branches with their slots through a carve and a rebalance, and they still propose", async () => {
    // A branch under the placement (carved to its shard) and some
    // elsewhere (moved, or not, by the rebalance).
    const prefixes = [
      `${PREFIX}{br}:`,
      ...Array.from({ length: 6 }, (_, n) => `{brm${n}}:`),
    ];
    const branches: { id: string; prefix: string }[] = [];
    for (const prefix of prefixes) {
      await put(`${prefix}k`, "base");
      const made = await callJson("POST", "/branches", { prefix });
      expect(made.status, await made.clone().text()).toBe(201);
      const { id } = await made.json<{ id: string }>();
      const written = await call(
        `/branches/${id}/kv/${encodeURIComponent(`${prefix}k`)}`,
        { method: "PUT", body: `branched ${prefix}` },
      );
      expect(written.status, await written.clone().text()).toBe(200);
      await written.body?.cancel();
      branches.push({ id, prefix });
    }
    const before = await authoritativeMap();
    await placeAll();
    expect((await planRebalance(6)).ok).toBe(true);
    await finishRebalance();
    const after = await authoritativeMap();
    // The rebalance moved at least one of them.
    expect(
      prefixes.some(
        (prefix) =>
          ownerOfSlot(before, slotOf(prefix)) !==
          ownerOfSlot(after, slotOf(prefix)),
      ),
    ).toBe(true);
    for (const { id, prefix } of branches) {
      const through = await call(
        `/branches/${id}/kv/${encodeURIComponent(`${prefix}k`)}`,
      );
      expect(through.status, prefix).toBe(200);
      expect(through.headers.get("x-stratadb-branched"), prefix).toBe("true");
      expect(await through.text()).toBe(`branched ${prefix}`);
      const proposal = await callJson(
        "POST",
        `/branches/${id}/changeset?prefix=${encodeURIComponent(prefix)}`,
        {},
        { "idempotency-key": `carry-${id}` },
      );
      expect(proposal.status, await proposal.clone().text()).toBe(201);
      const { id: changeset } = await proposal.json<{ id: string }>();
      const approved = await callJson(
        "POST",
        `/admin/changesets/${changeset}/approve`,
        {},
      );
      expect(
        (await approved.json<{ changeset: { status: string } }>()).changeset
          .status,
      ).toBe("applied");
      expect(await read(`${prefix}k`)).toBe(`branched ${prefix}`);
    }
  }, 240_000);

  it("keeps a suspended client's carried branches closed on the shards they move to", async () => {
    const name = unique("brs").toLowerCase();
    const made = await callJson("POST", "/admin/clients", { name });
    expect(made.status, await made.clone().text()).toBe(201);
    const { token } = await made.json<{ token: string }>();
    const asAgent = (path: string, init: RequestInit = {}) =>
      callAnonymous(path, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          ...(init.headers as Record<string, string> | undefined),
        },
      });
    const branches: { id: string; prefix: string }[] = [];
    for (let n = 0; n < 6; n++) {
      const prefix = `{brs${n}}:`;
      const branch = await asAgent("/branches", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prefix }),
      });
      expect(branch.status, await branch.clone().text()).toBe(201);
      branches.push({ id: (await branch.json<{ id: string }>()).id, prefix });
    }
    const suspended = await callJson(
      "POST",
      `/admin/clients/${name}/suspend`,
      {},
    );
    expect(suspended.status, await suspended.clone().text()).toBe(200);
    const before = await authoritativeMap();
    expect((await planRebalance(6)).ok).toBe(true);
    await finishRebalance();
    const after = await authoritativeMap();
    let moved = 0;
    for (const { id, prefix } of branches) {
      const owner = ownerOfSlot(after, slotOf(prefix));
      if (owner !== ownerOfSlot(before, slotOf(prefix))) {
        moved += 1;
      }
      // Carried to its new owner...
      const rows = await runInDurableObject(
        shardStub(owner),
        (_instance: Shard, state) =>
          state.storage.sql
            .exec("SELECT 1 FROM kv_branches WHERE id = ?", id)
            .toArray().length,
      );
      expect(rows, prefix).toBe(1);
      // ...which refuses the suspended client's write on it, though the
      // isolate's gate takes the client for free.
      clearSuspensionCache();
      clearClientCache();
      rememberFreeForTests(name);
      const write = await asAgent(
        `/branches/${id}/kv/${encodeURIComponent(`${prefix}k`)}`,
        { method: "PUT", body: "v" },
      );
      expect(write.status, prefix).toBe(403);
      expect((await write.json<ErrorBody>()).error).toBe("client_suspended");
    }
    expect(moved).toBeGreaterThan(0);
  }, 240_000);

  it("refuses a cluster restore and a promotion while it holds keys", async () => {
    await placeAll();
    const response = await callJson("POST", "/admin/cluster-restore", {
      suffix: "r1",
      time: runtimeNow(),
    });
    expect(response.status).toBe(409);
    expect((await response.json<ErrorBody>()).error).toBe("promotion_refused");
  }, 120_000);
});
