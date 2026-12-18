import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { BACKUP_RETENTION_MS } from "../../src/backup/backup";
import type { Result } from "../../src/core/errors";
import type { Directory } from "../../src/directory/directory";
import { MAX_VALUE_BYTES } from "../../src/core/validation";
import { BLOB_GRACE_MS } from "../../src/kv/kv";
import {
  COPY_PROMOTABLE_MS,
  COPY_TAKEOVER_MS,
} from "../../src/shard/promotion";
import type { Shard } from "../../src/shard/shard";
import { directory, resetCluster, shardStub, status } from "../support/cluster";
import {
  call,
  present,
  unique,
  uniqueOnShard,
  type ErrorBody,
} from "../support/helpers";
import { runtimeNow } from "../support/clock";

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.reason}`);
  }
  return result.value;
}

const SOURCE = "shard-1";
const DAY_MS = 24 * 60 * 60 * 1_000;

async function put(key: string, body: string): Promise<void> {
  const response = await call(`/kv/${key}`, { method: "PUT", body });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  await response.body?.cancel();
}

function promote(copy: string): Promise<Response> {
  return call(`/admin/shards/${copy}/promote`, { method: "POST" });
}

/** Moves a copy's recorded replacement time `ms` into the past. */
async function age(copy: string, ms: number): Promise<void> {
  await runInDurableObject(shardStub(copy), (_instance: Shard, state) => {
    state.storage.sql.exec(
      "UPDATE backup_state SET restored_replaced_at = restored_replaced_at - ?",
      ms,
    );
  });
}

beforeEach(async () => {
  await resetCluster();
  await directory().getMap();
});

describe("the age of a restored copy", () => {
  it("leaves a day between the last takeover and the first deletion of a value a copy needs", () => {
    expect(COPY_PROMOTABLE_MS).toBe(BACKUP_RETENTION_MS);
    expect(COPY_TAKEOVER_MS).toBeGreaterThan(COPY_PROMOTABLE_MS);
    expect(COPY_TAKEOVER_MS).toBeLessThanOrEqual(BLOB_GRACE_MS - DAY_MS);
  });

  it("refuses to promote a copy whose large values its source may have deleted from R2", async () => {
    const key = uniqueOnShard("stale", SOURCE);
    const copy = unique("shard-1-restored");
    const source = shardStub(SOURCE);
    await put(key, "x".repeat(MAX_VALUE_BYTES * 2));
    const { currentLsn } = await source.flushLog();
    // The large value is replaced, and collected a while later: its
    // object goes to the trash.
    await put(key, "small");
    await runInDurableObject(source, (_instance: Shard, state) => {
      state.storage.sql.exec(
        "UPDATE kv_versions SET superseded_at = 1 WHERE superseded_at IS NOT NULL",
      );
    });
    await put(key, "small2");
    const trash = await runInDurableObject(source, (_instance: Shard, state) =>
      state.storage.sql
        .exec<{ blob: string }>("SELECT blob FROM blob_trash")
        .toArray(),
    );
    expect(trash).toHaveLength(1);
    await source.flushLog();
    // Inside the retention window, the state before the replacement is
    // restored: it refers to the object in the trash.
    valueOf(await shardStub(copy).restoreFrom(SOURCE, { lsn: currentLsn }));
    const restored = await shardStub(copy).backupStatus();
    expect(restored.restoredReplacedAt).not.toBeNull();
    // The copy waits past the retention window; its source empties the
    // trash on schedule, asking only live shards (the copy is not one).
    await age(copy, COPY_PROMOTABLE_MS + 60_000);
    await runInDurableObject(source, (_instance: Shard, state) => {
      state.storage.sql.exec("UPDATE blob_trash SET delete_after = 0");
    });
    expect(await runDurableObjectAlarm(source)).toBe(true);
    const id = present(trash[0], "a trashed value").blob.split(":")[1];
    expect(await env.BACKUPS.head(`blobs/${id}`)).toBeNull();

    // Promoted, the copy would answer 500 for the key: refused instead.
    const promoted = await promote(copy);
    expect(promoted.status).toBe(409);
    const body: ErrorBody = await promoted.json();
    expect(body.error).toBe("promotion_refused");
    expect(body.reason).toMatch(/replaced on its source more than 30/);
    // Nothing changed hands: the source serves the key.
    const read = await call(`/kv/${key}`);
    expect(read.status).toBe(200);
    expect(await read.text()).toBe("small2");
    expect((await status()).promotion).toBeNull();
  });

  it("promotes a copy inside the window, measured from when its source replaced the state", async () => {
    const key = uniqueOnShard("fresh", SOURCE);
    const copy = unique("shard-1-restored");
    const source = shardStub(SOURCE);
    await put(key, "one");
    const { currentLsn } = await source.flushLog();
    const before = runtimeNow();
    await put(key, "two");
    await source.flushLog();
    valueOf(await shardStub(copy).restoreFrom(SOURCE, { lsn: currentLsn }));
    const { restoredReplacedAt } = await shardStub(copy).backupStatus();
    // The time of the source's first change after the restore point.
    expect(restoredReplacedAt).toBeGreaterThanOrEqual(before);
    expect(restoredReplacedAt).toBeLessThanOrEqual(runtimeNow());
    await age(copy, COPY_PROMOTABLE_MS - DAY_MS);
    const promoted = await promote(copy);
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    const read = await call(`/kv/${key}`);
    expect(await read.text()).toBe("one");
    // A live shard again: nothing to record.
    expect((await shardStub(copy).backupStatus()).restoredReplacedAt).toBe(
      null,
    );
  });

  it("refuses a copy restored before its age was recorded", async () => {
    const key = uniqueOnShard("old", SOURCE);
    const copy = unique("shard-1-restored");
    await put(key, "one");
    await shardStub(SOURCE).flushLog();
    valueOf(await shardStub(copy).restoreFrom(SOURCE, {}));
    // As code from before the column left it.
    await runInDurableObject(shardStub(copy), (_instance: Shard, state) => {
      state.storage.sql.exec(
        "UPDATE backup_state SET restored_replaced_at = NULL",
      );
    });
    const promoted = await promote(copy);
    expect(promoted.status).toBe(409);
    const body: ErrorBody = await promoted.json();
    expect(body.error).toBe("promotion_refused");
    expect(body.reason).toMatch(/restore it again/);
  });

  it("abandons a planned promotion whose copy grew too old to take over", async () => {
    const key = uniqueOnShard("late", SOURCE);
    const copy = unique("shard-1-restored");
    await put(key, "one");
    await shardStub(SOURCE).flushLog();
    valueOf(await shardStub(copy).restoreFrom(SOURCE, {}));
    // Planned in time, then the copy ages past the takeover bound before
    // it takes over (a Directory that kept failing in between).
    await runInDurableObject(directory(), (instance: Directory) => {
      const original = instance["checkCopies"].bind(instance);
      let first = true;
      instance["checkCopies"] = async (
        ...args: Parameters<typeof original>
      ) => {
        if (first) {
          first = false;
          await age(copy, COPY_TAKEOVER_MS);
        }
        return original(...args);
      };
    });
    const promoted = await promote(copy);
    expect(promoted.status).toBe(409);
    expect((await promoted.json<ErrorBody>()).error).toBe("promotion_refused");
    expect((await status()).promotion).toBeNull();
    // The source serves its slots again.
    const read = await call(`/kv/${key}`);
    expect(read.status).toBe(200);
    expect(await read.text()).toBe("one");
  });
});
