import {
  createExecutionContext,
  createScheduledController,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearConfigCache,
  CONFIG_KV_KEY,
  DEFAULT_CONFIG,
  saveConfig,
} from "../../src/core/config";
import { VERSION_RETENTION_MS } from "../../src/kv/kv";
import { BLOB_KEY_PREFIX } from "../../src/kv/large-values";
import {
  ORPHAN_MIN_AGE_MS,
  type OrphanSweepRun,
  type OrphanSweepStatus,
  type SweepLimits,
} from "../../src/directory/orphan-sweep";
import { slotOf } from "../../src/slots/partition";
import type { Shard } from "../../src/shard/shard";
import {
  INITIAL_SHARD_COUNT,
  ownerOfSlot,
  shardNames,
} from "../../src/cluster/shard-map";
import worker from "../../src/index";
import { BLOB_RETRY_MIN_MS } from "../../src/shard/shard";
import { MAX_VALUE_BYTES } from "../../src/core/validation";
import {
  directory,
  finishRebalance,
  planRebalance,
  resetCluster,
  shardStub,
  status,
} from "../support/cluster";
import {
  call,
  callJson,
  unique,
  uniqueOnShard as uniqueOn,
} from "../support/helpers";
import { alarmRunByHand, runtimeNow } from "../support/clock";

const HOUR_MS = 60 * 60 * 1_000;

const INITIAL_SHARDS = shardNames(INITIAL_SHARD_COUNT);

/** Object ids in key order, as R2 lists them (they are plain ASCII). */
function ordered(ids: readonly string[]): string[] {
  return [...ids].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
}

/** A value too large for a shard row: it goes to R2. */
const big = (fill: string): string =>
  fill.repeat(Math.ceil((MAX_VALUE_BYTES * 2) / fill.length));

beforeEach(async () => {
  await resetCluster();
  await env.CONFIG.delete(CONFIG_KV_KEY);
  clearConfigCache();
  await directory().getMap();
});

afterEach(async () => {
  vi.useRealTimers();
  await env.CONFIG.delete(CONFIG_KV_KEY);
  clearConfigCache();
});

/**
 * Moves the clock of this isolate (the tests', the Worker's and the
 * Durable Objects') `ms` ahead of the real time. R2 keeps stamping uploads
 * with the real time, so every object already in the bucket is that much
 * older to the sweep.
 */
function clockAhead(ms: number): void {
  const real = runtimeNow();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(real + ms);
}

/** Runs the sweep now, a day and an hour after every upload so far. */
async function sweepLater(
  limits: Partial<SweepLimits> = {},
  ahead = ORPHAN_MIN_AGE_MS + HOUR_MS,
): Promise<OrphanSweepRun> {
  clockAhead(ahead);
  try {
    return await directory().sweepOrphans(true, limits);
  } finally {
    vi.useRealTimers();
  }
}

async function put(
  key: string,
  value: string,
  headers: Record<string, string> = {},
): Promise<void> {
  const response = await call(`/kv/${key}`, {
    method: "PUT",
    body: value,
    headers,
  });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  await response.body?.cancel();
}

async function read(key: string): Promise<string> {
  const response = await call(`/kv/${key}`);
  expect(response.status).toBe(200);
  return response.text();
}

/** Uploads an object no version refers to: the leftover of a dead write. */
async function orphan(): Promise<string> {
  const id = crypto.randomUUID();
  await env.BACKUPS.put(`${BLOB_KEY_PREFIX}${id}`, "lost bytes");
  return id;
}

/** The ids of every object holding a large value. */
async function objectIds(): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.BACKUPS.list({
      prefix: BLOB_KEY_PREFIX,
      ...(cursor === undefined ? {} : { cursor }),
    });
    ids.push(
      ...page.objects.map((object) => object.key.slice(BLOB_KEY_PREFIX.length)),
    );
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return ordered(ids);
}

/** The object ids in one shard's trash. */
function trashOf(shard: string): Promise<string[]> {
  return runInDurableObject(shardStub(shard), (_i: Shard, state) =>
    state.storage.sql
      .exec<{ blob: string }>("SELECT blob FROM blob_trash")
      .toArray()
      .map((row) => row.blob.slice(row.blob.indexOf(":") + 1)),
  );
}

/** The object ids in the trash of every shard of the map (and `more`). */
async function trashed(more: readonly string[] = []): Promise<string[]> {
  const shards = new Set([...(await status()).map.slots, ...more]);
  const ids: string[] = [];
  for (const shard of shards) {
    ids.push(...(await trashOf(shard)));
  }
  return ordered(ids);
}

/** The id of the one object a large value's write left, given those before. */
async function newObject(before: readonly string[]): Promise<string> {
  const fresh = (await objectIds()).filter((id) => !before.includes(id));
  expect(fresh).toHaveLength(1);
  return fresh[0] ?? "";
}

/** Empties a shard's trash now, as its alarm does after the grace period. */
async function emptyTrash(shard: string): Promise<void> {
  await runInDurableObject(shardStub(shard), async (_i: Shard, state) => {
    state.storage.sql.exec("UPDATE blob_trash SET delete_after = 0");
    await state.storage.setAlarm(alarmRunByHand());
  });
  await runDurableObjectAlarm(shardStub(shard));
}

describe("the orphan sweep", () => {
  it("trashes an old object nothing references, which the trash then deletes", async () => {
    const key = unique("kept");
    await put(key, big("k"));
    const kept = await newObject([]);
    const lost = await orphan();

    const run = await sweepLater();
    expect(run).toMatchObject({
      outcome: "pass_finished",
      scanned: 2,
      young: 0,
      referenced: 1,
      trashed: 1,
      trashedBytes: "lost bytes".length,
    });
    // In the trash of the shard its id hashes to, not deleted yet.
    const holder = ownerOfSlot((await status()).map, slotOf(lost));
    expect(await trashOf(holder)).toEqual([lost]);
    expect(await trashed()).toEqual([lost]);
    expect(await objectIds()).toEqual(ordered([kept, lost]));

    await emptyTrash(holder);
    expect(await objectIds()).toEqual([kept]);
    expect(await read(key)).toBe(big("k"));
  });

  // One key per shard in the two tests below: an orphan goes to the trash
  // of the shard its id hashes to, which checks its own rows once more, so
  // a key on that shard alone would not show that the others were asked.
  it("keeps objects referenced only by superseded versions still retained", async () => {
    const olds: string[] = [];
    for (const shard of INITIAL_SHARDS) {
      const key = uniqueOn("superseded", shard);
      await put(key, big("old"));
      olds.push(await newObject(olds));
      await put(key, "small now");
    }
    // A snapshot read may still need the old versions for five minutes.
    const run = await sweepLater();
    expect(run).toMatchObject({ scanned: 4, referenced: 4, trashed: 0 });
    expect(await trashed()).toEqual([]);
    expect(await objectIds()).toEqual(ordered(olds));
  });

  it("leaves objects a shard already trashed where they are", async () => {
    const olds: string[] = [];
    for (const shard of INITIAL_SHARDS) {
      const key = uniqueOn("collected", shard);
      await put(key, big("old"));
      olds.push(await newObject(olds));
      await put(key, "small now");
      await runInDurableObject(shardStub(shard), (_i: Shard, state) => {
        state.storage.sql.exec(
          "UPDATE kv_versions SET superseded_at = superseded_at - ? WHERE key = ?",
          VERSION_RETENTION_MS + 10_000,
          key,
        );
      });
      await put(key, "collects the old version");
      expect(await trashOf(shard)).toEqual([olds.at(-1)]);
    }
    const graceEnds = (): Promise<unknown[]> =>
      Promise.all(
        INITIAL_SHARDS.map((shard) =>
          runInDurableObject(shardStub(shard), (_i: Shard, state) =>
            state.storage.sql.exec("SELECT delete_after FROM blob_trash").one(),
          ),
        ),
      );
    const before = await graceEnds();

    const run = await sweepLater();
    expect(run).toMatchObject({ scanned: 4, referenced: 4, trashed: 0 });
    // No grace period restarts, and no second shard holds one.
    expect(await trashed()).toEqual(ordered(olds));
    expect(await graceEnds()).toEqual(before);
  });

  it("keeps an object younger than a day, referenced or not", async () => {
    await put(unique("young"), big("y"));
    const lost = await orphan();
    for (const ahead of [0, ORPHAN_MIN_AGE_MS - HOUR_MS]) {
      const run = await sweepLater({}, ahead);
      expect(run).toMatchObject({
        outcome: "pass_finished",
        scanned: 2,
        young: 2,
        trashed: 0,
      });
    }
    expect(await trashed()).toEqual([]);
    expect(await objectIds()).toContain(lost);
  });

  it("carries a pass on from where the last run stopped", async () => {
    const uploaded: string[] = [];
    for (let i = 0; i < 5; i++) {
      uploaded.push(await orphan());
    }
    const lost = ordered(uploaded);
    const limits = { pageSize: 2, pagesPerRun: 1 };
    const first = await sweepLater(limits);
    expect(first).toMatchObject({ outcome: "swept", scanned: 2, trashed: 2 });
    let progress: OrphanSweepStatus = await directory().orphanSweepStatus();
    expect(progress.resumed).toBe(true);
    expect(progress.current).toMatchObject({ pages: 1, trashed: 2 });
    // The first two ids in key order, and only those.
    expect(await trashed()).toEqual(lost.slice(0, 2));

    const second = await sweepLater(limits);
    expect(second).toMatchObject({ outcome: "swept", scanned: 2, trashed: 2 });
    expect(await trashed()).toEqual(lost.slice(0, 4));

    const third = await sweepLater(limits);
    expect(third).toMatchObject({
      outcome: "pass_finished",
      scanned: 1,
      trashed: 1,
    });
    expect(await trashed()).toEqual(lost);
    progress = await directory().orphanSweepStatus();
    expect(progress.passStartedAt).toBeNull();
    expect(progress.lastPass).toMatchObject({
      pages: 3,
      scanned: 5,
      trashed: 5,
    });
    expect(progress.lastRun).toMatchObject({ outcome: "pass_finished" });
  });

  it("does nothing in read-only mode or with its switch off", async () => {
    const lost = await orphan();
    await saveConfig(env, { ...DEFAULT_CONFIG, readOnly: true });
    expect((await sweepLater()).outcome).toBe("read_only");
    await saveConfig(env, { ...DEFAULT_CONFIG, orphanSweepEnabled: false });
    clearConfigCache();
    expect((await sweepLater()).outcome).toBe("disabled");
    expect(await trashed()).toEqual([]);

    await saveConfig(env, DEFAULT_CONFIG);
    clearConfigCache();
    expect((await sweepLater()).trashed).toBe(1);
    expect(await trashed()).toEqual([lost]);
  });

  it("waits while slots change hands, then keeps what moved", async () => {
    const key = uniqueOn("moving", "shard-0");
    await put(key, big("m"));
    const kept = await newObject([]);
    const lost = await orphan();
    expect((await planRebalance(5)).ok).toBe(true);
    const waiting = await sweepLater();
    expect(waiting).toMatchObject({ outcome: "waiting_for_moves", trashed: 0 });
    expect(await trashed()).toEqual([]);

    await finishRebalance();
    const run = await sweepLater();
    expect(run).toMatchObject({ outcome: "pass_finished", trashed: 1 });
    expect(await trashed()).toEqual([lost]);
    expect(await objectIds()).toEqual(ordered([kept, lost]));
    expect(await read(key)).toBe(big("m"));
  });

  it("waits, without asking the Directory each second, while slots move", async () => {
    const key = uniqueOn("trash-wait", "shard-0");
    const owner = shardStub("shard-0");
    await put(key, big("t"));
    const id = await newObject([]);
    await runInDurableObject(owner, (_i: Shard, state) => {
      state.storage.sql.exec(
        "INSERT INTO blob_trash (blob, delete_after) VALUES (?, 0)",
        `1:${id}x`,
      );
    });
    expect((await planRebalance(5)).ok).toBe(true);
    const asked = runtimeNow();
    await runInDurableObject(owner, (_i: Shard, state) =>
      state.storage.setAlarm(asked),
    );
    await runDurableObjectAlarm(owner);
    await runInDurableObject(owner, async (_i: Shard, state) => {
      // Deferred: the entry stays, and the next try waits.
      expect(
        state.storage.sql.exec("SELECT 1 FROM blob_trash").toArray(),
      ).toHaveLength(1);
      expect(await state.storage.getAlarm()).toBeGreaterThanOrEqual(
        asked + BLOB_RETRY_MIN_MS,
      );
    });

    await finishRebalance();
    await runInDurableObject(owner, async (instance: Shard, state) => {
      // As if the wait were over.
      instance["blobRetryAt"] = 0;
      await state.storage.setAlarm(alarmRunByHand());
    });
    await runDurableObjectAlarm(owner);
    await runInDurableObject(owner, (_i: Shard, state) => {
      expect(
        state.storage.sql.exec("SELECT 1 FROM blob_trash").toArray(),
      ).toHaveLength(0);
    });
    expect(await read(key)).toBe(big("t"));
  });

  it("after a promotion, trashes the values it dropped and keeps the copy's", async () => {
    const source = "shard-0";
    const restored = uniqueOn("restored", source);
    const dropped = uniqueOn("dropped", source);
    await put(restored, big("r"));
    const restoredId = await newObject([]);
    const { currentLsn: lsn } = await shardStub(source).flushLog();
    // After the restore point: the copy will never see this value, and the
    // promotion empties the old shard without trashing its object.
    await put(dropped, big("d"));
    const droppedId = await newObject([restoredId]);
    await shardStub(source).flushLog();

    const copy = `${source}-sweep`;
    const restore = await callJson("POST", `/admin/shards/${copy}/restore`, {
      from: source,
      lsn,
    });
    expect(restore.status, await restore.clone().text()).toBe(200);
    await restore.body?.cancel();
    const promoted = await call(`/admin/shards/${copy}/promote`, {
      method: "POST",
    });
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    await promoted.body?.cancel();
    expect((await status()).map.slots).not.toContain(source);

    const run = await sweepLater();
    expect(run).toMatchObject({ scanned: 2, referenced: 1, trashed: 1 });
    expect(await trashed([source])).toEqual([droppedId]);
    expect(await read(restored)).toBe(big("r"));
  });

  it("runs from the Cron Trigger, and not while switched off", async () => {
    const lost = await orphan();
    const runCron = async (): Promise<void> => {
      clockAhead(ORPHAN_MIN_AGE_MS + HOUR_MS);
      try {
        const ctx = createExecutionContext();
        await worker.scheduled(createScheduledController(), env, ctx);
        await waitOnExecutionContext(ctx);
      } finally {
        vi.useRealTimers();
      }
    };
    await saveConfig(env, { ...DEFAULT_CONFIG, orphanSweepEnabled: false });
    await runCron();
    expect(await trashed()).toEqual([]);
    await saveConfig(env, DEFAULT_CONFIG);
    await runCron();
    expect(await trashed()).toEqual([lost]);
  });

  it("reports and runs through the admin route", async () => {
    const before = await call("/admin/orphan-sweep");
    expect(before.status).toBe(200);
    expect(await before.json()).toMatchObject({
      passStartedAt: null,
      lastRun: null,
      minAgeMs: ORPHAN_MIN_AGE_MS,
    });
    await orphan();
    const run = await call("/admin/orphan-sweep", { method: "POST" });
    expect(run.status).toBe(200);
    // Uploaded just now: too young.
    expect(await run.json()).toMatchObject({
      outcome: "pass_finished",
      scanned: 1,
      young: 1,
      trashed: 0,
    });
    const after = await call("/admin/orphan-sweep");
    expect(await after.json()).toMatchObject({
      lastPass: { scanned: 1, young: 1 },
      lastRun: { outcome: "pass_finished" },
    });
  });

  it("finds an object's versions by an index, not a scan", async () => {
    const plan = await runInDurableObject(
      shardStub("shard-0"),
      (_i: Shard, state) =>
        state.storage.sql
          .exec<{ detail: string }>(
            `EXPLAIN QUERY PLAN
             SELECT 1 FROM kv_versions
             WHERE blob IS NOT NULL AND substr(blob, instr(blob, ':') + 1) = ?
             UNION ALL
             SELECT 1 FROM blob_trash WHERE substr(blob, instr(blob, ':') + 1) = ?
             LIMIT 1`,
            "id",
            "id",
          )
          .toArray()
          .map((row) => row.detail)
          .join("\n"),
    );
    expect(plan).toContain("kv_versions_by_blob_id");
    expect(plan).toContain("blob_trash_by_blob_id");
  });
});
