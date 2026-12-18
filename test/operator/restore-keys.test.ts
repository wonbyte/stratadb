/**
 * Restoring single keys from a restored copy into the live cluster.
 */
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Directory } from "../../src/directory/directory";
import {
  INITIAL_SHARD_COUNT,
  initialShardMap,
  ownerOfSlot,
  placementShardName,
} from "../../src/cluster/shard-map";
import { slotOf } from "../../src/slots/partition";
import {
  MAX_RESTORE_KEYS,
  type RestoreKeysReport,
} from "../../src/operator/restore-keys";
import { MAX_KEY_BYTES } from "../../src/core/validation";
import { directory, resetCluster, shardStub } from "../support/cluster";
import { call, callJson, unique, uniqueOnShard } from "../support/helpers";
import { runtimeNow, instantBetween } from "../support/clock";

const SOURCE = "shard-1";

async function put(
  key: string,
  value: string,
  headers: Record<string, string> = {},
): Promise<void> {
  const response = await call(`/kv/${encodeURIComponent(key)}`, {
    method: "PUT",
    body: value,
    headers,
  });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  await response.body?.cancel();
}

async function remove(key: string): Promise<void> {
  const response = await call(`/kv/${encodeURIComponent(key)}`, {
    method: "DELETE",
  });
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

/** Restores `from` (SOURCE) as of now into a copy, after shipping its log. */
async function copyOfNow(copy: string, from = SOURCE): Promise<void> {
  await shardStub(from).flushLog();
  const time = await instantBetween();
  const restored = await callJson("POST", `/admin/shards/${copy}/restore`, {
    from,
    time,
  });
  expect(restored.status, await restored.clone().text()).toBe(200);
  await restored.body?.cancel();
}

async function restoreKeys(
  body: unknown,
): Promise<{ status: number; body: RestoreKeysReport }> {
  const response = await callJson("POST", "/admin/restore-keys", body);
  return { status: response.status, body: await response.json() };
}

beforeEach(async () => {
  await resetCluster();
  await directory().getMap();
});

describe("restoring keys into the live cluster", () => {
  it("puts named keys back as they were, and deletes what did not exist", async () => {
    const [kept, changed, gone, born] = ["kept", "changed", "gone", "born"].map(
      (name) => uniqueOnShard(`rk-${name}`, SOURCE),
    ) as [string, string, string, string];
    await put(kept, "same");
    await put(changed, "before");
    await put(gone, "before");
    await put(changed, "x".repeat(70_000)); // a large value, then
    await put(changed, "good");
    await copyOfNow("shard-1-rk1");

    // The mistake: overwrite, delete, create.
    await put(changed, "bad");
    await remove(gone);
    await put(born, "should not exist");

    const keys = [kept, changed, gone, born];
    const dry = await restoreKeys({ from: "shard-1-rk1", keys, dryRun: true });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    expect(dry.body).toMatchObject({ written: 3, deleted: 1, skipped: 0 });
    expect(await read(changed)).toBe("bad");

    const done = await restoreKeys({ from: "shard-1-rk1", keys });
    expect(done.status).toBe(200);
    expect(done.body.results).toEqual([
      { key: kept, action: "write" },
      { key: changed, action: "write" },
      { key: gone, action: "write" },
      { key: born, action: "delete" },
    ]);
    expect(await read(kept)).toBe("same");
    expect(await read(changed)).toBe("good");
    expect(await read(gone)).toBe("before");
    expect(await read(born)).toBeNull();
  });

  it("restores a tag page by page, with large values and time-to-live", async () => {
    const tag = `{${uniqueOnShard("rk-tag", SOURCE)}}`;
    // The keys of one tag share a slot, so all are on the tag's shard.
    const keys = Array.from({ length: 5 }, (_, i) => `${tag}:${i}`);
    const big = "b".repeat(100_000);
    await put(keys[0] as string, big);
    for (const key of keys.slice(1)) {
      await put(key, `v-${key}`, { "x-stratadb-ttl": "3600" });
    }
    await copyOfNow("shard-1-rk2");
    for (const key of keys) {
      await remove(key);
    }
    await put(`${tag}:9`, "written after");

    const first = await restoreKeys({
      from: "shard-1-rk2",
      prefix: `${tag}:`,
      limit: 3,
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ written: 3, deleted: 0 });
    expect(first.body.next).toBe(keys[2]);
    const second = await restoreKeys({
      from: "shard-1-rk2",
      prefix: `${tag}:`,
      after: first.body.next,
      limit: 3,
    });
    expect(second.body).toMatchObject({ written: 2, deleted: 1, next: null });

    expect(await read(keys[0] as string)).toBe(big);
    const ttl = await call(`/kv/${encodeURIComponent(keys[1] as string)}`);
    expect(await ttl.text()).toBe(`v-${keys[1]}`);
    expect(Number(ttl.headers.get("x-stratadb-expires-at"))).toBeGreaterThan(
      runtimeNow(),
    );
    expect(await read(`${tag}:9`)).toBeNull();
  });

  it("pages a tag in SQLite's key order, with characters above U+FFFF", async () => {
    const tag = `{${uniqueOnShard("rk-astral", SOURCE)}}`;
    // SQLite orders by UTF-8 bytes: U+FFFF before U+10000. UTF-16 code
    // units (JavaScript's <) put U+10000 first.
    const one = `${tag}:\u{10000}`;
    const two = `${tag}:\u{10001}`;
    await put(one, "one");
    await put(two, "two");
    await copyOfNow("shard-1-rk-astral");
    const stray = `${tag}:\uffff`; // created after the restore point
    await put(stray, "should be removed");

    const deleted: string[] = [];
    let after: string | null = null;
    for (let pages = 0; pages < 5; pages++) {
      const page = await restoreKeys({
        from: "shard-1-rk-astral",
        prefix: `${tag}:`,
        limit: 1,
        ...(after === null ? {} : { after }),
      });
      expect(page.status, JSON.stringify(page.body)).toBe(200);
      deleted.push(
        ...page.body.results
          .filter((result) => result.action === "delete")
          .map((result) => result.key),
      );
      after = page.body.next;
      if (after === null) {
        break;
      }
    }
    expect(after).toBeNull();
    expect(deleted).toEqual([stray]);
    expect(await read(one)).toBe("one");
    expect(await read(two)).toBe("two");
    expect(await read(stray)).toBeNull();
  });

  it("skips keys whose slot the copy does not hold, and refuses a live shard", async () => {
    const elsewhere = uniqueOnShard("rk-elsewhere", "shard-2");
    await put(elsewhere, "live");
    await copyOfNow("shard-1-rk3");
    const result = await restoreKeys({
      from: "shard-1-rk3",
      keys: [elsewhere],
    });
    expect(result.body.results).toEqual([
      {
        key: elsewhere,
        action: "skip",
        reason: "the copy does not hold this key's slot",
      },
    ]);
    expect(await read(elsewhere)).toBe("live");

    const live = await restoreKeys({ from: "shard-2", keys: [elsewhere] });
    expect(live.status).toBe(400);
  });

  it("validates the request", async () => {
    for (const body of [
      {},
      { from: "c" },
      { from: "c", keys: [], prefix: "{a}:" },
      { from: "c", keys: [] },
      { from: "c", keys: ["k"], limit: 0 },
      { from: "c", prefix: "{a}:", dryRun: "yes" },
      // prefix and after are checked as GET /kv checks them.
      { from: "c", prefix: `{a}:${"x".repeat(MAX_KEY_BYTES)}` },
      { from: "c", prefix: "{a}:", after: `{a}:${"x".repeat(MAX_KEY_BYTES)}` },
      { from: "c", prefix: "{a}:", after: "{a}:/../b" },
      { from: "c", prefix: "{a}:", after: 7 },
    ]) {
      expect((await restoreKeys(body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it("takes 100 keys of the longest length", async () => {
    // The body was read with the default 4 KiB limit (found in review).
    await copyOfNow("shard-1-rk-long");
    const keys = Array.from({ length: MAX_RESTORE_KEYS }, (_, i) =>
      `${i}:`.padEnd(MAX_KEY_BYTES, "k"),
    );
    const dry = await restoreKeys({
      from: "shard-1-rk-long",
      keys,
      dryRun: true,
    });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    expect(dry.body.results).toHaveLength(MAX_RESTORE_KEYS);
  });
});

describe("restoring keys around a tenant placement", () => {
  /** Makes a placement of `prefix` on one shard and migrates it whole. */
  async function placeAll(prefix: string): Promise<string> {
    const created = await callJson("POST", "/admin/placements", {
      prefix,
      shards: 1,
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const { id } = await created.json<{ id: number }>();
    await runInDurableObject(
      directory(),
      async (instance: Directory, state) => {
        await instance.migratePlacement(id);
        await state.storage.deleteAlarm();
      },
    );
    while ((await directory().stepMoves()) !== "idle") {
      // Each step copies a page or moves the migration on.
    }
    return placementShardName(id, 1, 0);
  }

  it("refuses a copy of a slot's owner for keys a placement holds (review: it deleted them)", async () => {
    const tag = unique("t");
    const prefix = `acme/{${tag}}:`;
    const key = `${prefix}a`;
    const owner = ownerOfSlot(
      initialShardMap(INITIAL_SHARD_COUNT),
      slotOf(key),
    );
    await put(key, "before-carve");
    await placeAll("acme/");
    await put(key, "after-carve");

    // The copy holds the slot whole, and the carve's purge is in its log:
    // it has nothing under the prefix.
    const copy = `${owner}-rk-placed`;
    await copyOfNow(copy, owner);
    for (const body of [
      { from: copy, prefix, dryRun: true },
      { from: copy, prefix },
      { from: copy, keys: [key] },
    ]) {
      const result = await restoreKeys(body);
      expect(result.status, JSON.stringify(result.body)).toBe(400);
      expect(JSON.stringify(result.body)).toContain("placement's shard");
    }
    expect(await read(key)).toBe("after-carve");
  });

  it("restores placed keys from a copy of the placement's shard", async () => {
    const tag = unique("t");
    const prefix = `acme/{${tag}}:`;
    const key = `${prefix}a`;
    const shard = await placeAll("acme/");
    await put(key, "good");
    const copy = `${shard}-rk`;
    await copyOfNow(copy, shard);
    await put(key, "bad");
    const result = await restoreKeys({ from: copy, prefix });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.results).toEqual([{ key, action: "write" }]);
    expect(await read(key)).toBe("good");
  });

  it("refuses a copy of a placement's shard for keys outside the placement", async () => {
    const tag = unique("t");
    const placed = `acme/{${tag}}:a`;
    // The same tag, so the same slot, but outside the placement's prefix:
    // the slot's owner holds it.
    const prefix = `other/{${tag}}:`;
    const outside = `${prefix}b`;
    const shard = await placeAll("acme/");
    await put(placed, "placed");
    await put(outside, "outside");
    const copy = `${shard}-rk-out`;
    await copyOfNow(copy, shard);
    for (const body of [
      { from: copy, prefix, dryRun: true },
      { from: copy, prefix },
      { from: copy, keys: [outside] },
    ]) {
      const result = await restoreKeys(body);
      expect(result.status, JSON.stringify(result.body)).toBe(400);
      expect(JSON.stringify(result.body)).toContain("slot's shard");
    }
    expect(await read(outside)).toBe("outside");
  });
});
