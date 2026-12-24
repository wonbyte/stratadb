/**
 * Eviction: the runtime may drop a Durable Object from memory between any
 * two requests, and does so on every deploy. Each object keeps a few
 * fields in memory (a note of the pending alarm, the trash's back-off, a
 * restore under way, the Directory's step chains); none may be needed for
 * correctness. Each test stops an object at a point where such a field is
 * set, evicts it with `evictDurableObject` (storage kept, memory reset),
 * and checks that the work still finishes from storage alone.
 *
 * Crashes at every step of a transfer's two-phase commit, and of a slot
 * move, are in coordinator.test.ts and directory.test.ts; an unfinished
 * snapshot carried over an eviction is in backup.test.ts.
 */

import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  coordinatorFor,
  type Coordinator,
} from "../../src/coordinator/coordinator";
import type { Directory } from "../../src/directory/directory";
import type { Result } from "../../src/core/errors";
import type { TransferLeg } from "../../src/ledger/holds";
import type { Account } from "../../src/ledger/ledger";
import type { KvTxnRequest } from "../../src/coordinator/kv-commits";
import { BLOB_KEY_PREFIX } from "../../src/kv/large-values";
import { slotOf } from "../../src/slots/partition";
import type { Shard } from "../../src/shard/shard";
import { MAX_VALUE_BYTES } from "../../src/core/validation";
import {
  directory,
  evictEverything,
  evictIfRunning,
  finishRebalance,
  ownerCounts,
  planRebalance,
  resetCluster,
  shardStub,
  status,
} from "../support/cluster";
import {
  autoKey,
  call,
  callJson,
  freshShard,
  initialOwner,
  present,
  unassignedShard,
  unique,
  uniqueOnShard,
} from "../support/helpers";
import { alarmRunByHand } from "../support/clock";

beforeEach(async () => {
  await resetCluster();
  await directory().getMap();
});

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.reason}`);
  }
  return result.value;
}

/** When the object's alarm is set for; null when none is. */
function alarmOf(stub: DurableObjectStub): Promise<number | null> {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.getAlarm(),
  );
}

/** Runs the object's alarm now, whenever it was set for. */
async function fireAlarmNow(stub: DurableObjectStub): Promise<boolean> {
  await runInDurableObject(stub, (_instance, state) =>
    state.storage.setAlarm(alarmRunByHand()),
  );
  return runDurableObjectAlarm(stub);
}

async function put(key: string, value: string): Promise<number> {
  const response = await call(`/kv/${key}`, { method: "PUT", body: value });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  await response.body?.cancel();
  return Number(response.headers.get("etag")?.replaceAll('"', ""));
}

async function read(
  key: string,
): Promise<{ status: number; value: string; version: number }> {
  const response = await call(`/kv/${key}`);
  return {
    status: response.status,
    value: await response.text(),
    version: Number(response.headers.get("etag")?.replaceAll('"', "")),
  };
}

async function balanceOf(accountId: string): Promise<number> {
  const response = await call(`/ledger/accounts/${accountId}`);
  expect(response.status).toBe(200);
  return (await response.json<Account>()).balance;
}

function count(stub: DurableObjectStub, query: string): Promise<number> {
  return runInDurableObject(
    stub,
    (_instance, state) => state.storage.sql.exec(query).toArray().length,
  );
}

describe("a shard's alarm", () => {
  it("still settles an in-doubt hold when a write after an eviction re-arms it", async () => {
    // alarmAt, the shard's note of its pending alarm, is lost on eviction.
    // The next write then sets the alarm for shipping, over the one set
    // for the hold's check: the check must still come after.
    const bank = uniqueOnShard("bank", "shard-2");
    const alice = uniqueOnShard("alice", "shard-0");
    const bob = uniqueOnShard("bob", "shard-1");
    await (
      await callJson("PUT", `/ledger/accounts/${bank}`, { kind: "system" })
    ).body?.cancel();
    for (const user of [alice, bob]) {
      await (
        await callJson("PUT", `/ledger/accounts/${user}`, {})
      ).body?.cancel();
    }
    const funded = await callJson(
      "POST",
      "/ledger/transfers",
      { fromAccount: bank, toAccount: alice, amount: 100 },
      { "idempotency-key": unique("fund") },
    );
    expect(funded.status).toBe(201);
    await funded.body?.cancel();

    // A prepare whose coordinator never recorded the transfer: only the
    // shard's own check can release it.
    const owner = shardStub("shard-0");
    const debit: TransferLeg = {
      transferId: unique("orphan"),
      accountId: alice,
      counterparty: bob,
      amount: -40,
      attempt: 1,
    };
    valueOf(await owner.prepareTransfer(debit, "r"));
    // The shipping alarm runs; the hold is not due, so the alarm is left
    // pointing at its check.
    expect(await runDurableObjectAlarm(owner)).toBe(true);
    const holdCheck = await alarmOf(owner);
    expect(holdCheck).not.toBeNull();

    await evictDurableObject(owner);
    expect(await alarmOf(owner)).toBe(holdCheck);
    await put(uniqueOnShard("after-evict", "shard-0"), "v");
    expect(await runDurableObjectAlarm(owner)).toBe(true);
    expect((await owner.backupStatus()).pendingRecords).toBe(0);
    // The hold is still pending and still watched.
    expect(await count(owner, "SELECT 1 FROM holds")).toBe(1);
    expect(await alarmOf(owner)).not.toBeNull();

    await runInDurableObject(owner, (_instance: Shard, state) => {
      state.storage.sql.exec("UPDATE holds SET check_at = 0");
    });
    await evictDurableObject(owner);
    expect(await fireAlarmNow(owner)).toBe(true);
    expect(await count(owner, "SELECT 1 FROM holds")).toBe(0);
    expect(await balanceOf(alice)).toBe(100);
  });

  it("empties the trash after an eviction reset its back-off", async () => {
    // blobRetryAt / blobRetryDelay are in memory: an eviction brings the
    // next try forward, and must neither lose an entry nor delete an
    // object a value still uses.
    const key = uniqueOnShard("trash", "shard-0");
    const owner = shardStub("shard-0");
    await put(key, "x".repeat(MAX_VALUE_BYTES * 2));
    const lost = crypto.randomUUID();
    await env.BACKUPS.put(`${BLOB_KEY_PREFIX}${lost}`, "lost bytes");
    await runInDurableObject(owner, (_instance: Shard, state) => {
      state.storage.sql.exec(
        "INSERT INTO blob_trash (blob, delete_after) VALUES (?, 0)",
        `${"lost bytes".length}:${lost}`,
      );
    });
    // Slots are moving: the pass is put off, and backs off.
    valueOf(await planRebalance(5));
    expect(await fireAlarmNow(owner)).toBe(true);
    expect(await count(owner, "SELECT 1 FROM blob_trash")).toBe(1);
    expect(await alarmOf(owner)).not.toBeNull();

    await finishRebalance();
    await evictDurableObject(owner);
    expect(await count(owner, "SELECT 1 FROM blob_trash")).toBe(1);
    expect(await fireAlarmNow(owner)).toBe(true);
    expect(await count(owner, "SELECT 1 FROM blob_trash")).toBe(0);
    expect(await env.BACKUPS.head(`${BLOB_KEY_PREFIX}${lost}`)).toBeNull();
    const live = await read(key);
    expect(live.status).toBe(200);
    expect(live.value).toBe("x".repeat(MAX_VALUE_BYTES * 2));
  });
});

describe("a restore", () => {
  it("is run again from storage after a failure and an eviction, and stays inert meanwhile", async () => {
    // `restoring` is in memory; what a restore leaves behind is not.
    const source = await freshShard();
    for (let batch = 0; batch < 3; batch++) {
      valueOf(
        await source.putValue(
          `k${batch}`,
          `v${batch}`,
          { kind: "any" },
          autoKey(),
        ),
      );
      await source.flushLog();
    }
    const name = (await source.backupStatus()).shard;
    const { objects } = await env.BACKUPS.list({
      prefix: `shards/${name}/log/`,
    });
    expect(objects.length).toBeGreaterThanOrEqual(3);
    const middle = objects[1]?.key ?? "";
    const bytes = await (await env.BACKUPS.get(middle))?.text();
    await env.BACKUPS.delete(middle);

    const copy = unassignedShard();
    const failed = await copy.restoreFrom(name, {});
    expect(!failed.ok && failed.error.code).toBe("backup_incomplete");
    await evictDurableObject(copy);

    // A half-restored copy: marked as one, so its alarm ships nothing and
    // no other backup may be poured into it.
    const copyName = (await copy.backupStatus()).shard;
    expect((await copy.backupStatus()).restoredFrom).toBe(name);
    await fireAlarmNow(copy);
    const shipped = await env.BACKUPS.list({ prefix: `shards/${copyName}/` });
    expect(shipped.objects).toHaveLength(0);
    const other = await copy.restoreFrom(unique("other-source"), {});
    expect(!other.ok && other.error.code).toBe("restore_target_not_empty");

    await env.BACKUPS.put(middle, bytes ?? "");
    await evictDurableObject(copy);
    const report = valueOf(await copy.restoreFrom(name, {}));
    expect(report.restoredLsn).toBe((await source.backupStatus()).currentLsn);
    expect(await copy.digest()).toEqual(await source.digest());
  });
});

describe("a multi-slot key-value transaction", () => {
  it("is committed once, from storage, when every object is evicted after the decision", async () => {
    const keys: string[] = [];
    const owners = new Set<string>();
    for (let index = 0; keys.length < 2; index++) {
      const key = `{${unique("evict")}-${index}}:k`;
      if (!owners.has(initialOwner(key))) {
        owners.add(initialOwner(key));
        keys.push(key);
      }
    }
    const txnId = unique("txn");
    const request: KvTxnRequest = {
      txnId,
      fingerprint: `fp-${txnId}`,
      parts: keys
        .map((key) => ({
          slot: slotOf(key),
          reads: [],
          writes: [{ key, value: `${txnId}:${key}` }],
        }))
        .sort((a, b) => a.slot - b.slot),
    };
    const coordinator = coordinatorFor(env, txnId);
    await coordinator.beginKv(request, "r");
    expect(await coordinator.advanceKv(txnId)).toBe("committing");

    await evictIfRunning(coordinator);
    await evictEverything();

    await runInDurableObject(coordinator, (_instance: Coordinator, state) => {
      state.storage.sql.exec(
        "UPDATE kv_txns SET due_at = 1 WHERE txn_id = ?",
        txnId,
      );
    });
    expect(await fireAlarmNow(coordinator)).toBe(true);
    expect((await coordinator.kvStatus(txnId))?.state).toBe("committed");
    const versions = new Map<string, number>();
    for (const key of keys) {
      const after = await read(key);
      expect(after.value).toBe(`${txnId}:${key}`);
      versions.set(key, after.version);
      const owner = shardStub(initialOwner(key));
      expect(await count(owner, "SELECT 1 FROM kv_parts")).toBe(0);
      expect(await count(owner, "SELECT 1 FROM kv_locks")).toBe(0);
    }

    // Evicted again, and driven again: nothing is applied a second time.
    await evictIfRunning(coordinator);
    await evictEverything();
    expect(await coordinator.advanceKv(txnId)).toBe("committed");
    await fireAlarmNow(coordinator);
    for (const key of keys) {
      expect((await read(key)).version).toBe(versions.get(key));
    }
  });
});

describe("a promotion", () => {
  it("finishes when the Directory, the source and the copy are evicted between its steps", async () => {
    // The Directory's promotion and move chains are in memory.
    const source = "shard-1";
    const copyName = unique("shard-1-copy");
    const keys = Array.from({ length: 4 }, () =>
      uniqueOnShard("promo", source),
    );
    for (const key of keys) {
      await put(key, `${key}-first`);
    }
    const { currentLsn } = await shardStub(source).flushLog();
    let latest = 0;
    for (const key of keys) {
      latest = await put(key, `${key}-second`);
    }
    await shardStub(source).flushLog();
    const copy = shardStub(copyName);
    valueOf(await copy.restoreFrom(source, { lsn: currentLsn }));

    await runInDurableObject(
      directory(),
      async (instance: Directory, state) => {
        // A stub made here: one from outside belongs to the test's context.
        const backup = await shardStub(copyName).backupStatus();
        const records = await shardStub(copyName).listSlots();
        // Private: planned as the Directory's promote does, without running.
        const planPromotion: unknown = Reflect.get(instance, "planPromotion");
        expect(typeof planPromotion).toBe("function");
        if (typeof planPromotion === "function") {
          state.storage.transactionSync(() =>
            planPromotion.call(instance, copyName, backup, records),
          );
        }
      },
    );
    let steps = 0;
    while ((await status()).promotion !== null && steps < 10) {
      steps += 1;
      await evictEverything();
      await evictIfRunning(copy);
      await directory().stepMoves();
      // Never two owners of a slot, at any step.
      for (const owners of (await ownerCounts()).values()) {
        expect(owners).toBeLessThanOrEqual(1);
      }
    }

    // Fence, take over, commit: an eviction before each of them.
    expect(steps).toBeGreaterThanOrEqual(3);
    const after = await status();
    expect(after.promotion).toBeNull();
    expect(after.map.slots).toContain(copyName);
    expect(after.map.slots).not.toContain(source);
    for (const key of keys) {
      expect((await read(key)).value).toBe(`${key}-first`);
    }
    // No version the source handed out is issued again.
    expect(await put(keys[0] ?? "", "after")).toBeGreaterThan(latest);
  });
});

describe("an instance started without its name", () => {
  it("still files its backups under the shard's name", async () => {
    // An alarm set before the platform kept names with alarms, or a stub
    // made from the id's string, starts an instance whose ctx.id has no
    // name; calls by name then reach that same instance.
    const shard = await freshShard();
    const id = env.SHARD.idFromString(shard.id.toString());
    const name = present(shard.id.name, "the test shard's name");
    await runInDurableObject(shard, (_instance, state) => {
      state.abort("a new instance");
    }).catch(() => undefined);
    const nameless = env.SHARD.get(id);
    expect((await nameless.backupStatus()).shard).toBe(name);
  });
});
