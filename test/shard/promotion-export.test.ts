import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type {
  ExportRecord,
  ExportSink,
  PromotionMarkerRecord,
} from "../../src/backup/export";
import type { Result } from "../../src/core/errors";
import type { TransferLeg } from "../../src/ledger/holds";
import { shardNames, INITIAL_SHARD_COUNT } from "../../src/cluster/shard-map";
import type { Shard } from "../../src/shard/shard";
import {
  allShardNames,
  directory,
  resetCluster,
  shardStub,
} from "../support/cluster";
import {
  byCodeUnits,
  call,
  callJson,
  clockPast,
  unique,
  uniqueOnShard,
} from "../support/helpers";
import { alarmRunByHand, runtimeNow } from "../support/clock";

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.reason}`);
  }
  return result.value;
}

const SOURCE = "shard-1";

/** One stream for the whole deployment, as docs/deploying.md sets it up. */
class Stream implements ExportSink {
  readonly records: ExportRecord[] = [];
  send(records: ExportRecord[]): Promise<void> {
    this.records.push(...structuredClone(records));
    return Promise.resolve();
  }
}

async function bind(name: string, stream: Stream): Promise<void> {
  await runInDurableObject(shardStub(name), (instance: Shard) => {
    instance["exportBinding"] = () => stream;
    instance["exportRetryAt"] = 0;
  });
}

/** Runs a shard's alarm now: it ships and exports. */
async function alarm(name: string): Promise<void> {
  const stub = shardStub(name);
  await runInDurableObject(stub, (_instance: Shard, state) =>
    state.storage.setAlarm(alarmRunByHand()),
  );
  await runDurableObjectAlarm(stub);
}

/**
 * What a consumer keeps (docs/deploying.md, "Export to Basin"): every data
 * record but those a `superseded` marker discards.
 */
function kept(records: readonly ExportRecord[]): ExportRecord[] {
  const markers = records.filter(
    (record): record is PromotionMarkerRecord => record.tbl === "superseded",
  );
  return records.filter(
    (record) =>
      record.tbl !== "superseded" &&
      record.tbl !== "promoted" &&
      !markers.some(
        (marker) =>
          marker.shard === record.shard &&
          (marker.slot === null || marker.slot === record.slot) &&
          record.lsn > marker.restored_lsn &&
          record.lsn <= marker.lsn,
      ),
  );
}

/** Each entry's natural key, with every distinct row seen under it. */
function entriesByKey(
  records: readonly ExportRecord[],
): Map<string, Set<string>> {
  const byKey = new Map<string, Set<string>>();
  for (const record of records) {
    if (record.tbl === "entries") {
      const key = `${record.account_id}/${record.version}`;
      byKey.set(
        key,
        (byKey.get(key) ?? new Set()).add(
          `${record.transfer_id}:${record.amount}:${record.balance_after}`,
        ),
      );
    }
  }
  return byKey;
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
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  await response.body?.cancel();
}

async function openAccount(id: string, kind = "user"): Promise<void> {
  const response = await callJson("PUT", `/ledger/accounts/${id}`, { kind });
  expect(response.status).toBeLessThan(300);
  await response.body?.cancel();
}

async function putKey(key: string, value: string): Promise<void> {
  const response = await call(`/kv/${key}`, { method: "PUT", body: value });
  expect(response.status).toBeLessThan(300);
  await response.body?.cancel();
}

beforeEach(async () => {
  await resetCluster();
  await directory().getMap();
});

describe("the export across a promotion", () => {
  it("marks the source's discarded history, so the stream rebuilds the promoted state", async () => {
    const stream = new Stream();
    const copy = unique("shard-1-restored");
    await bind(SOURCE, stream);
    await bind(copy, stream);
    await alarm(SOURCE); // turns the export on
    const bank = uniqueOnShard("bank", SOURCE);
    const user = uniqueOnShard("user", SOURCE);
    const key = uniqueOnShard("key", SOURCE);
    await openAccount(bank, "system");
    await openAccount(user);
    await transfer(bank, user, 100, unique("t1"));
    await putKey(key, "one");
    const source = shardStub(SOURCE);
    const { currentLsn } = await source.flushLog();
    // After the restore point: history the promotion discards.
    const discarded = unique("t2");
    await transfer(bank, user, 5, discarded);
    await putKey(key, "discarded");
    await alarm(SOURCE);
    valueOf(await shardStub(copy).restoreFrom(SOURCE, { lsn: currentLsn }));
    const promoted = await call(`/admin/shards/${copy}/promote`, {
      method: "POST",
    });
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    // The promoted copy carries on from the restore point.
    const later = unique("t3");
    await transfer(bank, user, 7, later);
    await alarm(SOURCE);
    await alarm(copy);

    // Both shards marked the promotion on the stream.
    const markers = stream.records.filter(
      (record): record is PromotionMarkerRecord =>
        record.tbl === "superseded" || record.tbl === "promoted",
    );
    expect(markers.some((m) => m.tbl === "promoted" && m.shard === copy)).toBe(
      true,
    );
    const superseded = markers.filter((m) => m.tbl === "superseded");
    expect(superseded.length).toBeGreaterThan(0);
    for (const marker of superseded) {
      expect(marker).toMatchObject({
        shard: SOURCE,
        source: SOURCE,
        copy,
        restored_lsn: currentLsn,
      });
      expect(marker.slot).not.toBeNull();
    }

    // Without the markers, one natural key names two different entries.
    const raw = entriesByKey(stream.records);
    expect([...raw.values()].some((rows) => rows.size > 1)).toBe(true);
    // A consumer that drops what the markers discard sees each key once,
    // and the state the cluster is in.
    const view = kept(stream.records);
    for (const [natural, rows] of entriesByKey(view)) {
      expect(rows.size, `${natural}: ${[...rows].join(" vs ")}`).toBe(1);
    }
    const transfers = view
      .filter(
        (record) => record.tbl === "entries" && record.account_id === user,
      )
      .map((record) => (record.tbl === "entries" ? record.transfer_id : ""));
    expect(transfers).not.toContain(discarded);
    expect(transfers).toContain(later);
    const values = view
      .filter((record) => record.tbl === "kv_versions" && record.key === key)
      .map((record) => (record.tbl === "kv_versions" ? record.value : null));
    expect(values).toEqual(["one"]);
  });

  it("exports what a cluster restore settled on the copies, and drops what the cut discarded", async () => {
    const stream = new Stream();
    for (const name of allShardNames()) {
      await bind(name, stream);
      await alarm(name);
    }
    const bank = uniqueOnShard("bank", "shard-0");
    const bob = uniqueOnShard("bob", "shard-2");
    const carol = uniqueOnShard("carol", "shard-3");
    await openAccount(bank, "system");
    for (const user of [bob, carol]) {
      await openAccount(user);
      await transfer(bank, user, 1_000, unique(`fund-${user}`));
    }
    // Caught at the cut: committed on bob's shard, still held on carol's.
    const half = unique("cut-half");
    const legs: { debit: TransferLeg; credit: TransferLeg } = {
      debit: {
        transferId: half,
        accountId: carol,
        counterparty: bob,
        amount: -250,
        attempt: 1,
      },
      credit: {
        transferId: half,
        accountId: bob,
        counterparty: carol,
        amount: 250,
        attempt: 1,
      },
    };
    valueOf(await shardStub("shard-3").prepareTransfer(legs.debit, "t"));
    valueOf(await shardStub("shard-2").prepareTransfer(legs.credit, "t"));
    valueOf(await shardStub("shard-2").commitTransfer(legs.credit, "t"));
    for (const name of allShardNames()) {
      await shardStub(name).flushLog();
    }
    await clockPast(runtimeNow());
    const time = runtimeNow();
    await clockPast(time);
    // After the cut: lost by the restore.
    const lost = unique("after-the-cut");
    await transfer(bank, carol, 10, lost);
    for (const name of allShardNames()) {
      await alarm(name);
      await shardStub(name).flushLog();
    }

    const suffix = unique("r");
    const restored = await callJson("POST", "/admin/cluster-restore", {
      suffix,
      time,
    });
    expect(restored.status, await restored.clone().text()).toBe(200);
    const copies = shardNames(INITIAL_SHARD_COUNT).map(
      (name) => `${name}-${suffix}`,
    );
    for (const name of copies) {
      await bind(name, stream);
    }
    const promoted = await callJson("POST", "/admin/cluster-restore/promote", {
      suffix,
    });
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    for (const name of [...allShardNames(), ...copies]) {
      await alarm(name);
    }

    // Every source marked all of its history after its copy's restore
    // point as discarded.
    const superseded = stream.records.filter(
      (record): record is PromotionMarkerRecord => record.tbl === "superseded",
    );
    expect(superseded.map((marker) => marker.shard).sort(byCodeUnits)).toEqual(
      shardNames(INITIAL_SHARD_COUNT),
    );
    expect(superseded.every((marker) => marker.slot === null)).toBe(true);

    const view = kept(stream.records);
    for (const [natural, rows] of entriesByKey(view)) {
      expect(rows.size, `${natural}: ${[...rows].join(" vs ")}`).toBe(1);
    }
    const carols = view.filter(
      (record) => record.tbl === "entries" && record.account_id === carol,
    );
    const ids = carols.map((record) =>
      record.tbl === "entries" ? record.transfer_id : "",
    );
    // The debit the copy settled (committed) at the cut is in the stream,
    // from carol's copy; the transfer after the cut is not.
    expect(ids).toContain(half);
    expect(
      carols.find(
        (record) => record.tbl === "entries" && record.transfer_id === half,
      )?.shard,
    ).toBe(`shard-3-${suffix}`);
    expect(ids).not.toContain(lost);
  });
});
