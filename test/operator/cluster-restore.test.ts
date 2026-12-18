import { beforeEach, describe, expect, it } from "vitest";
import {
  closeCut,
  LOG_MARK_READ_CONCURRENCY,
  type ClusterRestoreReport,
} from "../../src/operator/cluster-restore";
import type { Result } from "../../src/core/errors";
import type { TransferLeg } from "../../src/ledger/holds";
import type { Account } from "../../src/ledger/ledger";
import { slotOf as slotOfKey } from "../../src/slots/partition";
import { INITIAL_SHARD_COUNT, shardNames } from "../../src/cluster/shard-map";
import {
  allShardNames,
  directory,
  finishRebalance,
  planRebalance,
  resetCluster,
  shardStub,
  status,
} from "../support/cluster";
import {
  ALL_SLOTS,
  call,
  callJson,
  envWith,
  present,
  unique,
  uniqueOnShard,
} from "../support/helpers";
import { env } from "cloudflare:workers";
import { runtimeNow, clockPast, instantBetween } from "../support/clock";

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.reason}`);
  }
  return result.value;
}

/** Keys spread over every initial shard. */
const KEYS = Array.from({ length: 40 }, (_, index) => `cut-${index}`);

async function putKey(key: string, value: string): Promise<void> {
  const response = await call(`/kv/${key}`, { method: "PUT", body: value });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  await response.body?.cancel();
}

async function readKey(key: string): Promise<string | null> {
  const response = await call(`/kv/${key}`);
  if (response.status !== 200) {
    await response.body?.cancel();
    return null;
  }
  return response.text();
}

async function openAccount(id: string, kind = "user"): Promise<void> {
  const response = await callJson("PUT", `/ledger/accounts/${id}`, { kind });
  expect(response.status).toBeLessThan(300);
  await response.body?.cancel();
}

async function transfer(
  from: string,
  to: string,
  amount: number,
  id: string,
): Promise<void> {
  const response = await callJson(
    "POST",
    "/ledger/transfers",
    { fromAccount: from, toAccount: to, amount },
    { "idempotency-key": id },
  );
  expect(response.status, await response.clone().text()).toBe(201);
  await response.body?.cancel();
}

async function balance(id: string): Promise<number> {
  const response = await call(`/ledger/accounts/${id}`);
  expect(response.status).toBe(200);
  return (await response.json<Account>()).balance;
}

/** The two legs of a cross-shard transfer, for driving 2PC by hand. */
function legs(
  transferId: string,
  from: string,
  to: string,
  amount: number,
): { debit: TransferLeg; credit: TransferLeg } {
  return {
    debit: {
      transferId,
      accountId: from,
      counterparty: to,
      amount: -amount,
      attempt: 1,
    },
    credit: {
      transferId,
      accountId: to,
      counterparty: from,
      amount,
      attempt: 1,
    },
  };
}

/** Ships every live shard's log to R2. */
async function flushAll(): Promise<void> {
  for (const name of allShardNames()) {
    await shardStub(name).flushLog();
  }
}

/** A restore point: everything before it is shipped, nothing at it. */
async function restorePoint(): Promise<number> {
  await flushAll();
  return await instantBetween();
}

async function clusterRestore(
  suffix: string,
  time: number,
): Promise<{ status: number; body: ClusterRestoreReport }> {
  const response = await callJson("POST", "/admin/cluster-restore", {
    suffix,
    time,
  });
  return { status: response.status, body: await response.json() };
}

function promote(suffix: string): Promise<Response> {
  return callJson("POST", "/admin/cluster-restore/promote", { suffix });
}

beforeEach(async () => {
  await resetCluster();
  await directory().getMap();
});

describe("cluster-wide consistent restore", () => {
  it("settles transfers caught at the cut and puts the cluster back as of then", async () => {
    const bank = uniqueOnShard("bank", "shard-0");
    const alice = uniqueOnShard("alice", "shard-1");
    const bob = uniqueOnShard("bob", "shard-2");
    const carol = uniqueOnShard("carol", "shard-3");
    await openAccount(bank, "system");
    for (const user of [alice, bob, carol]) {
      await openAccount(user);
      await transfer(bank, user, 1_000, `fund-${user}`);
    }
    for (const key of KEYS) {
      await putKey(key, `${key}-first`);
    }

    // Caught at the cut: prepared on both shards, decided on neither.
    const undecided = legs("cut-undecided", alice, bob, 100);
    valueOf(await shardStub("shard-1").prepareTransfer(undecided.debit, "t"));
    valueOf(await shardStub("shard-2").prepareTransfer(undecided.credit, "t"));
    // Caught at the cut: committed on bob's shard, still held on carol's.
    const half = legs("cut-half", carol, bob, 250);
    valueOf(await shardStub("shard-3").prepareTransfer(half.debit, "t"));
    valueOf(await shardStub("shard-2").prepareTransfer(half.credit, "t"));
    valueOf(await shardStub("shard-2").commitTransfer(half.credit, "t"));

    const time = await restorePoint();

    // After the restore point: all of this is lost by the restore.
    for (const key of KEYS) {
      await putKey(key, `${key}-second`);
    }
    await transfer(alice, carol, 10, "after-the-cut");
    await flushAll();

    const restored = await clusterRestore("r1", time);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body).toMatchObject({
      suffix: "r1",
      time,
      holds: { committed: 1, aborted: 2 },
      balanceSum: 0,
      pendingHolds: 0,
      unpairedTransfers: [],
      consistent: true,
    });
    expect(restored.body.copies.map((copy) => copy.copy)).toEqual(
      shardNames(INITIAL_SHARD_COUNT).map((name) => `${name}-r1`),
    );
    // The live cluster is untouched until the promotion.
    expect(await readKey(KEYS[0] as string)).toBe(`${KEYS[0]}-second`);

    const before = await status();
    const promoted = await promote("r1");
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    expect(await promoted.json()).toMatchObject({
      slots: before.map.slots.length,
      mapVersion: before.map.version + 1,
    });

    const after = await status();
    expect(after.promotion).toBeNull();
    expect(after.map.slots.every((owner) => owner.endsWith("-r1"))).toBe(true);
    for (const key of KEYS) {
      expect(await readKey(key)).toBe(`${key}-first`);
    }
    expect(await balance(alice)).toBe(1_000);
    expect(await balance(bob)).toBe(1_250);
    expect(await balance(carol)).toBe(750);

    const audit = await call("/admin/audit?deep=true");
    expect(await audit.json()).toMatchObject({
      consistent: true,
      balanceSum: 0,
      pendingHolds: 0,
      unpairedTransfers: [],
    });

    // The restored cluster is live: it takes writes and transfers.
    await putKey(KEYS[0] as string, "after promotion");
    expect(await readKey(KEYS[0] as string)).toBe("after promotion");
    await transfer(alice, carol, 10, "after-promotion");
    expect(await balance(carol)).toBe(760);
  });

  it("refuses to promote copies that cannot be made consistent", async () => {
    const bank = uniqueOnShard("bank", "shard-0");
    const dave = uniqueOnShard("dave", "shard-1");
    await openAccount(bank, "system");
    await openAccount(dave);
    // A credit committed on dave's shard whose debit never reached the
    // bank's shard before the cut: what clock skew between the two hosts
    // could produce. Nothing in the copies can pair it.
    const skewed = legs("skewed", bank, dave, 40);
    valueOf(await shardStub("shard-1").prepareTransfer(skewed.credit, "t"));
    valueOf(await shardStub("shard-1").commitTransfer(skewed.credit, "t"));
    const time = await restorePoint();

    const restored = await clusterRestore("r2", time);
    expect(restored.status).toBe(200);
    expect(restored.body.consistent).toBe(false);
    expect(restored.body.unpairedTransfers).toEqual(["skewed"]);
    expect(restored.body.balanceSum).toBe(40);

    const refused = await promote("r2");
    expect(refused.status).toBe(409);
    await refused.body?.cancel();
    expect((await status()).map.slots).not.toContain("shard-0-r2");

    const discarded = await call("/admin/cluster-restore?suffix=r2", {
      method: "DELETE",
    });
    expect(await discarded.json()).toEqual({
      deleted: shardNames(INITIAL_SHARD_COUNT).map((name) => `${name}-r2`),
    });
    expect((await shardStub("shard-0-r2").backupStatus()).restoredFrom).toBe(
      null,
    );
  });

  it("advances a copy whose shard's clock ran ahead, so no transfer is cut in two", async () => {
    const bank = uniqueOnShard("bank", "shard-0");
    const erin = uniqueOnShard("erin", "shard-1");
    await openAccount(bank, "system");
    await openAccount(erin);
    // The credit commits on erin's shard before the restore point, but the
    // bank's shard stamps its prepare of the debit after it: as if the
    // bank's clock ran ahead of erin's.
    const skewed = legs("ahead", bank, erin, 70);
    valueOf(await shardStub("shard-1").prepareTransfer(skewed.credit, "t"));
    valueOf(await shardStub("shard-1").commitTransfer(skewed.credit, "t"));
    const time = await restorePoint();
    valueOf(await shardStub("shard-0").prepareTransfer(skewed.debit, "t"));
    valueOf(await shardStub("shard-0").commitTransfer(skewed.debit, "t"));
    // Something unrelated after that, which must stay lost.
    await transfer(bank, erin, 5, "later");
    await flushAll();

    const restored = await clusterRestore("r4", time);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body).toMatchObject({
      balanceSum: 0,
      pendingHolds: 0,
      unpairedTransfers: [],
      consistent: true,
      // Advanced just past the prepare: settling commits the hold.
      holds: { committed: 1, aborted: 0 },
    });
    expect(restored.body.advanced.map((copy) => copy.copy)).toEqual([
      "shard-0-r4",
    ]);
    const [move] = restored.body.advanced;
    expect(move?.to).toBeGreaterThan(move?.from ?? Infinity);

    const promoted = await promote("r4");
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    await promoted.body?.cancel();
    expect(await balance(erin)).toBe(70);
    expect(await balance(bank)).toBe(-70);
  });

  it("advances a copy that missed the prepare of a committed key-value transaction", async () => {
    const left = uniqueOnShard("left", "shard-0");
    const right = uniqueOnShard("right", "shard-1");
    const txnId = "kv-ahead";
    // An attempt's number is the time it began (coordinator.ts nextAttempt).
    const attempt = runtimeNow();
    const part = (key: string, peers: number[]) => ({
      txnId,
      attempt,
      slot: slotOfKey(key),
      reads: [],
      writes: [{ key, value: `${key}-v` }],
      fingerprint: "f",
      peers,
    });
    const peers = [slotOfKey(left), slotOfKey(right)];
    const rightPart = part(right, peers);
    valueOf(await shardStub("shard-1").prepareKvPart(rightPart, "t"));
    valueOf(
      await shardStub("shard-1").commitKvPart(
        { txnId, attempt, slot: rightPart.slot },
        "t",
      ),
    );
    const time = await restorePoint();
    const leftPart = part(left, peers);
    valueOf(await shardStub("shard-0").prepareKvPart(leftPart, "t"));
    valueOf(
      await shardStub("shard-0").commitKvPart(
        { txnId, attempt, slot: leftPart.slot },
        "t",
      ),
    );
    await flushAll();

    const restored = await clusterRestore("r5", time);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.advanced.map((copy) => copy.copy)).toEqual([
      "shard-0-r5",
    ]);
    expect(restored.body.kvParts).toEqual({ committed: 1, aborted: 0 });
    expect(restored.body.consistent).toBe(true);

    const promoted = await promote("r5");
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    await promoted.body?.cancel();
    expect(await readKey(left)).toBe(`${left}-v`);
    expect(await readKey(right)).toBe(`${right}-v`);
  });

  it("advances a copy past the cut although a single-key write used the transaction's id", async () => {
    // Before, the cut closure counted the single-key write's commit record
    // as the missing part, so the copy was not advanced and the restored
    // transaction kept only some of its writes (found by the security
    // audit).
    const left = uniqueOnShard("left-s", "shard-0");
    const right = uniqueOnShard("right-s", "shard-1");
    let single = uniqueOnShard("single-s", "shard-0");
    while (slotOfKey(single) === slotOfKey(left)) {
      single = uniqueOnShard("single-s", "shard-0");
    }
    const txnId = unique("kv-ahead");
    const written = await call(`/kv/${single}`, {
      method: "PUT",
      body: "single",
      headers: { "idempotency-key": txnId },
    });
    expect(written.status, await written.clone().text()).toBe(201);
    await written.body?.cancel();
    const attempt = runtimeNow();
    const peers = [slotOfKey(left), slotOfKey(right)];
    const part = (key: string) => ({
      txnId,
      attempt,
      slot: slotOfKey(key),
      reads: [],
      writes: [{ key, value: `${key}-v` }],
      fingerprint: "a-transaction",
      peers,
    });
    const rightPart = part(right);
    valueOf(await shardStub("shard-1").prepareKvPart(rightPart, "t"));
    valueOf(
      await shardStub("shard-1").commitKvPart(
        { txnId, attempt, slot: rightPart.slot },
        "t",
      ),
    );
    const time = await restorePoint();
    const leftPart = part(left);
    valueOf(await shardStub("shard-0").prepareKvPart(leftPart, "t"));
    valueOf(
      await shardStub("shard-0").commitKvPart(
        { txnId, attempt, slot: leftPart.slot },
        "t",
      ),
    );
    await flushAll();

    const restored = await clusterRestore("r10", time);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.advanced.map((copy) => copy.copy)).toEqual([
      "shard-0-r10",
    ]);
    expect(restored.body.kvParts).toEqual({ committed: 1, aborted: 0 });

    const promoted = await promote("r10");
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    await promoted.body?.cancel();
    expect(await readKey(left)).toBe(`${left}-v`);
    expect(await readKey(right)).toBe(`${right}-v`);
  });

  it("does not commit a prepared part because another transaction under its id committed", async () => {
    // Before, a commit record matched by its fingerprint gave back only
    // the id, and every prepared part under that id was committed, even
    // one of a different transaction (found by the security audit).
    const left = uniqueOnShard("other-l", "shard-0");
    const right = uniqueOnShard("other-r", "shard-1");
    const far = uniqueOnShard("other-f", "shard-2");
    const txnId = unique("kv-reused");
    const attempt = runtimeNow();
    const committedPart = {
      txnId,
      attempt,
      slot: slotOfKey(right),
      reads: [],
      writes: [{ key: right, value: "from-b" }],
      fingerprint: "transaction-b",
      peers: [slotOfKey(right), slotOfKey(far)],
    };
    valueOf(await shardStub("shard-1").prepareKvPart(committedPart, "t"));
    // Transaction B's other part is still prepared at the cut: restore
    // commits it, and so asks about B's fingerprint as well as A's.
    valueOf(
      await shardStub("shard-2").prepareKvPart(
        {
          ...committedPart,
          slot: slotOfKey(far),
          writes: [{ key: far, value: "from-b" }],
        },
        "t",
      ),
    );
    valueOf(
      await shardStub("shard-1").commitKvPart(
        { txnId, attempt, slot: committedPart.slot },
        "t",
      ),
    );
    valueOf(
      await shardStub("shard-0").prepareKvPart(
        {
          txnId,
          attempt: attempt + 1,
          slot: slotOfKey(left),
          reads: [],
          writes: [{ key: left, value: "from-a" }],
          fingerprint: "transaction-a",
          peers: [slotOfKey(left), slotOfKey(`${left}-other`)],
        },
        "t",
      ),
    );
    const time = await restorePoint();
    await flushAll();

    const restored = await clusterRestore("r11", time);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    // B's part committed, A's aborted.
    expect(restored.body.kvParts).toEqual({ committed: 1, aborted: 1 });
  });

  it("does not commit a prepared part because a single-key write used its id", async () => {
    // Before, any commit record under the transaction's id counted, and a
    // single-key write keeps its record under the same stored key in its
    // own slot (found by the security audit).
    const left = uniqueOnShard("lone", "shard-0");
    const right = uniqueOnShard("single", "shard-1");
    const txnId = unique("kv-shared");
    const written = await call(`/kv/${right}`, {
      method: "PUT",
      body: "single",
      headers: { "idempotency-key": txnId },
    });
    expect(written.status, await written.clone().text()).toBe(201);
    await written.body?.cancel();
    const attempt = runtimeNow();
    valueOf(
      await shardStub("shard-0").prepareKvPart(
        {
          txnId,
          attempt,
          slot: slotOfKey(left),
          reads: [],
          writes: [{ key: left, value: "from-txn" }],
          fingerprint: "a-transaction",
          peers: [slotOfKey(left), slotOfKey(`${left}-other`)],
        },
        "t",
      ),
    );
    const time = await restorePoint();
    await flushAll();

    const restored = await clusterRestore("r9", time);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.kvParts).toEqual({ committed: 0, aborted: 1 });
  });

  it("brings back a slot that was moving at the restore point from its source", async () => {
    for (const key of KEYS) {
      await putKey(key, `${key}-first`);
    }
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    // Copy part of the first slot live, so the target holds some of it.
    const [move] = (await status()).moves;
    if (move === undefined) {
      throw new Error("expected a move");
    }
    await directory().stepMoves();
    await directory().stepMoves();
    const time = await restorePoint();
    await finishRebalance();
    await flushAll();

    // The map now has shard-4, which only received slots after the cut.
    const restored = await clusterRestore("r3", time);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.consistent).toBe(true);
    const target = restored.body.copies.find((copy) => copy.source === move.to);
    const source = restored.body.copies.find(
      (copy) => copy.source === move.from,
    );
    expect(target?.slots).toBe(0);
    expect(source?.slots).toBeGreaterThan(0);

    const promoted = await promote("r3");
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    await promoted.body?.cancel();
    const { map } = await status();
    expect(map.slots[move.slot]).toBe(`${move.from}-r3`);
    for (const key of KEYS) {
      expect(await readKey(key)).toBe(`${key}-first`);
    }
  });

  it("validates the request", async () => {
    const bad = await callJson("POST", "/admin/cluster-restore", {
      suffix: "Not OK",
      time: runtimeNow(),
    });
    expect(bad.status).toBe(400);
    await bad.body?.cancel();
    const noTime = await callJson("POST", "/admin/cluster-restore", {
      suffix: "ok",
    });
    expect(noTime.status).toBe(400);
    await noTime.body?.cancel();
  });
});

describe("closing the cut", () => {
  it("reads a few sources' logs at a time, however many shards there are", async () => {
    const pairs = Array.from(
      { length: LOG_MARK_READ_CONCURRENCY * 2 + 3 },
      () => {
        const source = unique("cut-source");
        return { source, copy: `${source}-copy` };
      },
    );
    // One copy holds every slot, as the cut needs; the rest hold none.
    await shardStub(present(pairs[0], "a pair").copy).assignSlots(ALL_SLOTS, 1);
    let reading = 0;
    let most = 0;
    const listed: string[] = [];
    const bucket = {
      async list(options: R2ListOptions): Promise<R2Objects> {
        reading += 1;
        most = Math.max(most, reading);
        listed.push(options.prefix ?? "");
        try {
          // One I/O round trip, so that the listings overlap.
          await clockPast(runtimeNow());
          return await env.BACKUPS.list(options);
        } finally {
          reading -= 1;
        }
      },
      get: (key: string) => env.BACKUPS.get(key),
    };
    const restoredLsns = new Map(pairs.map(({ copy }) => [copy, 0]));
    const closed = await closeCut(
      envWith({ BACKUPS: bucket }),
      pairs,
      restoredLsns,
      runtimeNow(),
    );
    expect(closed.advanced).toEqual([]);
    // Every source's log was looked at, in pair order, a batch at a time.
    expect(listed).toEqual(pairs.map(({ source }) => `shards/${source}/log/`));
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(LOG_MARK_READ_CONCURRENCY);
  });
});
