/**
 * Helpers for tests that run a whole cluster: the Directory, several
 * shards, KV and the Worker's router.
 */

import {
  evictDurableObject,
  listDurableObjectIds,
  reset,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Directory } from "../../src/directory/directory";
import type { RebalancePlan } from "../../src/directory/moves";
import type { DirectoryStatus } from "../../src/directory/store";
import type { Result } from "../../src/core/errors";
import type { LedgerAudit } from "../../src/ledger/ledger";
import {
  directoryStub,
  shardStub as residencyShardStub,
} from "../../src/cluster/residency";
import { clearMapCache } from "../../src/cluster/router";
import type { Shard } from "../../src/shard/shard";
import { SHARD_MAP_KV_KEY, shardNames } from "../../src/cluster/shard-map";

/** More shards than any test in this suite creates. */
const MAX_TEST_SHARDS = 8;

/** Returns a stub for the Directory, as the Worker takes it. */
export function directory(): DurableObjectStub<Directory> {
  return directoryStub(env);
}

/** Returns a stub for a real (routed) shard, as the Worker takes it. */
export function shardStub(name: string): DurableObjectStub<Shard> {
  return residencyShardStub(env, name);
}

/** The shards a test may have touched. */
export function allShardNames(): string[] {
  return shardNames(MAX_TEST_SHARDS);
}

/**
 * Deletes every object in the backup bucket. Shard names repeat from test
 * to test, so leftovers would be read as part of a later test's backup.
 */
export async function emptyBackups(): Promise<void> {
  for (;;) {
    const page = await env.BACKUPS.list();
    if (page.objects.length === 0) {
      return;
    }
    await env.BACKUPS.delete(page.objects.map((object) => object.key));
  }
}

/** Brings every object of a namespace that has ever existed into memory. */
async function wakeAll(namespace: DurableObjectNamespace): Promise<void> {
  for (const id of await listDurableObjectIds(namespace)) {
    await runInDurableObject(namespace.get(id), () => undefined);
  }
}

/**
 * Wipes all Durable Object storage, the published shard map and the
 * Worker's in-memory map cache, so each test starts from a cluster that has
 * never been bootstrapped.
 *
 * Two things about the test harness, both observed in @cloudflare/
 * vitest-plugin 1.10.1 rather than documented:
 *  - `reset()` only deletes the storage of objects that are in memory when
 *    it is called. An object that a test evicted would keep its data (for
 *    example the Directory would still hold a map while every shard had
 *    been wiped). So every object is woken first.
 *  - `reset()` does not clear KV or R2, so the published map and the
 *    backup bucket are emptied by hand.
 */
export async function resetCluster(): Promise<void> {
  await wakeAll(env.SHARD);
  await wakeAll(env.DIRECTORY);
  await wakeAll(env.COORDINATOR);
  await reset();
  await env.SHARD_MAP.delete(SHARD_MAP_KV_KEY);
  await emptyBackups();
  clearMapCache();
}

/** Reads the Directory's status. */
export function status(): Promise<DirectoryStatus> {
  return directory().status();
}

/**
 * Plans a rebalance but removes the alarm that would carry it out, so the
 * test decides when each step runs (with `directory().stepMoves()`).
 *
 * Without this, the real alarm fires in the background and races the test.
 * Planning and removing the alarm happen inside one Durable Object turn
 * with only storage operations between them, so the alarm cannot fire in
 * the gap.
 */
export function planRebalance(
  shardCount: number,
): Promise<Result<RebalancePlan>> {
  return runInDurableObject(directory(), async (instance: Directory, state) => {
    const plan = await instance.rebalance(shardCount);
    await state.storage.deleteAlarm();
    return plan;
  });
}

/**
 * Steps the Directory until no work is left. Correct whether or not an
 * alarm is also running: every step is idempotent.
 */
export async function finishRebalance(): Promise<void> {
  while ((await directory().stepMoves()) !== "idle") {
    // One state transition per call.
  }
}

/**
 * Steps the Directory until the first planned move has frozen its slot on
 * the source: the live copy is done and the slot stops serving.
 */
export async function freezeFirstMove(): Promise<void> {
  for (;;) {
    const [first] = (await directory().status()).moves;
    if (first === undefined || first.state === "frozen") {
      return;
    }
    await directory().stepMoves();
  }
}

/** Evicts an object if it is running; an idle object is already evicted. */
export async function evictIfRunning(stub: DurableObjectStub): Promise<void> {
  try {
    await evictDurableObject(stub);
  } catch {
    // Not running: nothing in memory to drop.
  }
}

/** Evicts the Directory and every shard. */
export async function evictEverything(): Promise<void> {
  await evictIfRunning(directory());
  for (const name of allShardNames()) {
    await evictIfRunning(shardStub(name));
  }
}

/** Audits every shard. */
export function auditAll(): Promise<LedgerAudit[]> {
  return Promise.all(
    allShardNames().map((name) => shardStub(name).auditLedger()),
  );
}

/**
 * For every slot, counts the shards that currently have it in the `owned`
 * state. The core safety property is that no count ever exceeds one.
 */
export async function ownerCounts(): Promise<Map<number, number>> {
  const counts = new Map<number, number>();
  for (const name of allShardNames()) {
    for (const record of await shardStub(name).listSlots()) {
      if (record.state === "owned") {
        counts.set(record.slot, (counts.get(record.slot) ?? 0) + 1);
      }
    }
  }
  return counts;
}
