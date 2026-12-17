import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { currentLsn } from "../src/changelog";
import type { Result } from "../src/errors";
import {
  capExportBacklog,
  EXPORT_SCHEMA_VERSION,
  EXPORTED_TABLES,
  exportRefusal,
  readExportState,
  toExportRecord,
  type ExportRecord,
  type ExportSink,
} from "../src/export";
import type { Shard } from "../src/shard";
import { directory, resetCluster, shardStub } from "./cluster";
import {
  autoKey,
  call,
  freshShard,
  initialOwner,
  unassignedShard,
} from "./helpers";

type ShardStub = DurableObjectStub<Shard>;

const REQUEST_ID = "test-request";
const ANY = { kind: "any" } as const;

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}`);
  }
  return result.value;
}

/** A stand-in for the pipeline binding: records what it is sent. */
class FakeSink implements ExportSink {
  readonly batches: ExportRecord[][] = [];
  failing = false;

  send(records: ExportRecord[]): Promise<void> {
    if (this.failing) {
      return Promise.reject(new Error("stream unavailable"));
    }
    this.batches.push(structuredClone(records));
    return Promise.resolve();
  }

  get records(): ExportRecord[] {
    return this.batches.flat();
  }
}

/** The parts of a shard instance these tests reach into. */
interface ShardInternals {
  exportBinding: () => ExportSink | null;
  exportResidency: () => { jurisdiction: unknown; acknowledged: unknown };
  exportRetryAt: number;
}

function internals(instance: Shard): ShardInternals {
  // A test seam: the shard reads its binding through exportBinding().
  return instance as unknown as ShardInternals;
}

/** Hands the shard a binding (or takes it away with null). */
async function bind(shard: ShardStub, sink: ExportSink | null): Promise<void> {
  await runInDurableObject(shard, (instance: Shard) => {
    internals(instance).exportBinding = () => sink;
    internals(instance).exportRetryAt = 0;
  });
}

/** How many change records the shard's log still holds. */
function logRows(shard: ShardStub): Promise<number> {
  return runInDurableObject(
    shard,
    (_instance: Shard, state) =>
      state.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM changelog")
        .one().n,
  );
}

async function writeSome(shard: ShardStub, round: string): Promise<void> {
  valueOf(await shard.putValue(`${round}-a`, "1", ANY, autoKey()));
  valueOf(await shard.putValue(`${round}-a`, "2", ANY, autoKey()));
  valueOf(await shard.deleteValue(`${round}-a`, ANY, autoKey()));
  valueOf(await shard.createAccount(`${round}-bank`, "system"));
  valueOf(await shard.createAccount(`${round}-alice`, "user"));
  valueOf(
    await shard.transfer(
      {
        transferId: `${round}-fund`,
        fromAccount: `${round}-bank`,
        toAccount: `${round}-alice`,
        amount: 100,
      },
      REQUEST_ID,
    ),
  );
}

describe("export to a pipeline stream", () => {
  it("does nothing and keeps nothing without a binding", async () => {
    const shard = await freshShard();
    await writeSome(shard, "off");
    await runDurableObjectAlarm(shard);
    await shard.flushLog();
    const status = await shard.backupStatus();
    expect(status.exportActive).toBe(false);
    expect(status.exportPendingRecords).toBe(0);
    expect(await logRows(shard)).toBe(0);
  });

  it("sends committed changes in order, with their natural keys", async () => {
    const shard = await freshShard();
    const sink = new FakeSink();
    await bind(shard, sink);
    await writeSome(shard, "on");
    await runDurableObjectAlarm(shard);

    const status = await shard.backupStatus();
    expect(status.exportActive).toBe(true);
    expect(status.exportedLsn).toBe(status.currentLsn);
    expect(status.exportPendingRecords).toBe(0);

    const records = sink.records;
    const lsns = records.map((record) => record.lsn);
    expect(lsns).toEqual(lsns.toSorted((a, b) => a - b));
    expect(new Set(lsns).size).toBe(lsns.length);
    for (const record of records) {
      expect(record.v).toBe(EXPORT_SCHEMA_VERSION);
      expect(record.shard).toBe(status.shard);
      expect(EXPORTED_TABLES).toContain(record.tbl);
    }

    const kv = records.filter((record) => record.tbl === "kv_versions");
    // Three versions; a superseded version is logged again (its
    // superseded_seq set) and exports exactly as it did the first time.
    const versions = new Map<string, ExportRecord>();
    for (const record of kv) {
      const id = `${record.key}/${record.seq}`;
      const seen = versions.get(id);
      if (seen !== undefined) {
        expect({ ...record, lsn: 0, at: 0 }).toEqual({
          ...seen,
          lsn: 0,
          at: 0,
        });
      }
      versions.set(id, record);
    }
    expect(
      [...versions.values()].map((record) =>
        record.tbl === "kv_versions" ? [record.op, record.value] : null,
      ),
    ).toEqual([
      ["put", "1"],
      ["put", "2"],
      ["del", null],
    ]);

    const entries = records.filter((record) => record.tbl === "entries");
    expect(
      entries.map((record) =>
        record.tbl === "entries"
          ? [record.account_id, record.version, record.amount]
          : null,
      ),
    ).toEqual(
      expect.arrayContaining([
        ["on-bank", 1, -100],
        ["on-alice", 1, 100],
      ]),
    );
    const accounts = records.filter((record) => record.tbl === "accounts");
    expect(
      accounts.some(
        (record) =>
          record.tbl === "accounts" &&
          record.account_id === "on-alice" &&
          record.version === 1 &&
          record.balance === 100,
      ),
    ).toBe(true);
  });

  it("keeps the cursor and the log when a send fails, and retries", async () => {
    const shard = await freshShard();
    const sink = new FakeSink();
    await bind(shard, sink);
    await writeSome(shard, "retry");
    sink.failing = true;
    await runDurableObjectAlarm(shard);
    // R2 has every record by now, but the stream has none.
    await shard.flushLog();
    const failed = await shard.backupStatus();
    expect(failed.exportActive).toBe(true);
    expect(failed.pendingRecords).toBe(0);
    expect(failed.exportPendingRecords).toBe(failed.currentLsn);
    expect(failed.exportedLsn).toBe(0);
    expect(await logRows(shard)).toBe(failed.currentLsn);
    expect(sink.records).toEqual([]);
    // The failure set a wait before the next try.
    const waiting = await runInDurableObject(
      shard,
      (instance: Shard) => internals(instance).exportRetryAt,
    );
    expect(waiting).toBeGreaterThan(Date.now());

    sink.failing = false;
    await bind(shard, sink);
    await runDurableObjectAlarm(shard);
    const done = await shard.backupStatus();
    expect(done.exportedLsn).toBe(done.currentLsn);
    // Everything the failed try would have sent, nothing lost: the
    // first write's version is there.
    expect(
      sink.records.some(
        (record) => record.tbl === "kv_versions" && record.key === "retry-a",
      ),
    ).toBe(true);
    // Both readers are done with every record: the log is empty again.
    expect(await logRows(shard)).toBe(0);
  });

  it("does not truncate the log before the export has it", async () => {
    const shard = await freshShard();
    const sink = new FakeSink();
    await bind(shard, sink);
    await writeSome(shard, "hold");
    sink.failing = true;
    await runDurableObjectAlarm(shard);
    await shard.flushLog();
    const before = await shard.backupStatus();
    expect(before.shippedLsn).toBe(before.currentLsn);
    expect(await logRows(shard)).toBe(before.currentLsn);
    // More writes, shipped again: still nothing leaves the log.
    valueOf(await shard.putValue("hold-b", "x", ANY, autoKey()));
    await shard.flushLog();
    const after = await shard.backupStatus();
    expect(await logRows(shard)).toBe(after.currentLsn);
    expect(after.pendingRecords).toBe(0);
  });

  it("lets the log go when the binding is removed", async () => {
    const shard = await freshShard();
    const sink = new FakeSink();
    await bind(shard, sink);
    await writeSome(shard, "removed");
    sink.failing = true;
    await runDurableObjectAlarm(shard);
    await shard.flushLog();
    expect(await logRows(shard)).toBeGreaterThan(0);
    await bind(shard, null);
    await runDurableObjectAlarm(shard);
    const status = await shard.backupStatus();
    expect(status.exportActive).toBe(false);
    expect(await logRows(shard)).toBe(0);
  });

  it("starts with what R2 does not have yet when turned on", async () => {
    const shard = await freshShard();
    await writeSome(shard, "late");
    await shard.flushLog();
    const shipped = (await shard.backupStatus()).shippedLsn;
    const sink = new FakeSink();
    await bind(shard, sink);
    valueOf(await shard.putValue("late-b", "y", ANY, autoKey()));
    await runDurableObjectAlarm(shard);
    expect(sink.records.length).toBeGreaterThan(0);
    expect(sink.records.every((record) => record.lsn > shipped)).toBe(true);
  });

  it("never exports from a restored copy", async () => {
    const source = await freshShard();
    await writeSome(source, "copy");
    await source.flushLog();
    const copy = unassignedShard();
    const sink = new FakeSink();
    await bind(copy, sink);
    valueOf(await copy.restoreFrom((await source.backupStatus()).shard, {}));
    await runDurableObjectAlarm(copy);
    expect(sink.records).toEqual([]);
    expect((await copy.backupStatus()).exportActive).toBe(false);
  });

  it("skips ahead past a backlog the stream does not take", async () => {
    const shard = await freshShard();
    const sink = new FakeSink();
    await bind(shard, sink);
    await writeSome(shard, "cap");
    sink.failing = true;
    await runDurableObjectAlarm(shard);
    await shard.flushLog();
    const gap = await runInDurableObject(shard, (_instance: Shard, state) => {
      const sql = state.storage.sql;
      expect(capExportBacklog(sql, 1_000)).toBeNull();
      const skipped = capExportBacklog(sql, 2);
      return { skipped, state: readExportState(sql), lsn: currentLsn(sql) };
    });
    expect(gap.skipped).toEqual({ fromLsn: 1, toLsn: gap.lsn });
    expect(gap.state.exportedLsn).toBe(gap.lsn);
  });
});

describe("export of a promoted copy", () => {
  it("starts at the promotion: restored rows are not exported again", async () => {
    await resetCluster();
    await directory().getMap();
    const SOURCE = "shard-1";
    const COPY = "shard-1-restored";
    const keys = Array.from({ length: 100 }, (_, i) => `promoted-${i}`)
      .filter((key) => initialOwner(key) === SOURCE)
      .slice(0, 3);
    const source = shardStub(SOURCE);
    for (const key of keys) {
      valueOf(await source.putValue(key, "restored", ANY, autoKey()));
    }
    await source.flushLog();

    // The copy's export is already on (its object ran an alarm with the
    // binding before it was restored into), its cursor at 0.
    const copy = shardStub(COPY);
    const sink = new FakeSink();
    await bind(copy, sink);
    await runInDurableObject(copy, (instance: Shard) =>
      (instance as unknown as { alarm(): Promise<void> }).alarm(),
    );
    expect((await copy.backupStatus()).exportActive).toBe(true);

    valueOf(await copy.restoreFrom(SOURCE, {}));
    const response = await call(`/admin/shards/${COPY}/promote`, {
      method: "POST",
    });
    expect(response.status, await response.clone().text()).toBe(200);
    await response.body?.cancel();

    // The cursor is at the copy's current LSN: the history the copy
    // restored, which the source exported already, is behind it.
    const promoted = await copy.backupStatus();
    expect(promoted.restoredFrom).toBeNull();
    expect(promoted.currentLsn).toBeGreaterThan(0);
    expect(promoted.exportedLsn).toBe(promoted.currentLsn);
    expect(promoted.exportPendingRecords).toBe(0);

    // What the copy commits from here on is exported, and only that.
    const after = keys[0] as string;
    valueOf(await copy.putValue(after, "promoted", ANY, autoKey()));
    await bind(copy, sink);
    await runDurableObjectAlarm(copy);
    expect(sink.records.length).toBeGreaterThan(0);
    expect(
      sink.records.every((record) => record.lsn > promoted.currentLsn),
    ).toBe(true);
    // The restored keys left alone are not exported again. (The rewritten
    // one's restored version is, once: superseding a version logs it again.)
    expect(
      sink.records.filter(
        (record) => record.tbl === "kv_versions" && record.key !== after,
      ),
    ).toEqual([]);
    expect(
      sink.records.some(
        (record) =>
          record.tbl === "kv_versions" &&
          record.key === after &&
          record.value === "promoted",
      ),
    ).toBe(true);
    const done = await copy.backupStatus();
    expect(done.exportedLsn).toBe(done.currentLsn);
  });
});

describe("export under a data-residency jurisdiction", () => {
  it("is refused unless the acknowledgement repeats the jurisdiction", () => {
    expect(exportRefusal("", undefined)).toBeNull();
    expect(exportRefusal(undefined, undefined)).toBeNull();
    expect(exportRefusal("eu", undefined)).toBe("jurisdiction");
    expect(exportRefusal("eu", "")).toBe("jurisdiction");
    expect(exportRefusal("eu", "us")).toBe("jurisdiction");
    expect(exportRefusal("eu", "yes")).toBe("jurisdiction");
    expect(exportRefusal("eu", "eu")).toBeNull();
    expect(exportRefusal("mars", "mars")).toBe("misconfigured");
  });

  async function residency(
    shard: ShardStub,
    jurisdiction: string,
    acknowledged: string | undefined,
  ): Promise<void> {
    await runInDurableObject(shard, (instance: Shard) => {
      internals(instance).exportResidency = () => ({
        jurisdiction,
        acknowledged,
      });
    });
  }

  it("keeps a shard in a jurisdiction from exporting without it", async () => {
    const shard = await freshShard();
    const sink = new FakeSink();
    await bind(shard, sink);
    await residency(shard, "eu", undefined);
    await writeSome(shard, "eu-refused");
    await runDurableObjectAlarm(shard);
    await shard.flushLog();
    expect(sink.records).toEqual([]);
    expect((await shard.backupStatus()).exportActive).toBe(false);
    // Nothing is kept for an export that does not run.
    expect(await logRows(shard)).toBe(0);
  });

  it("exports once the operator acknowledges the jurisdiction", async () => {
    const shard = await freshShard();
    const sink = new FakeSink();
    await bind(shard, sink);
    await residency(shard, "eu", "eu");
    await writeSome(shard, "eu-allowed");
    await runDurableObjectAlarm(shard);
    expect(sink.records.length).toBeGreaterThan(0);
    expect((await shard.backupStatus()).exportActive).toBe(true);
  });
});

describe("export records", () => {
  it("flag a large value without its R2 object name", () => {
    const record = toExportRecord("s", {
      lsn: 7,
      at: 1,
      table: "kv_versions",
      op: "put",
      row: ["k", 3, 9, "", 1, null, null, null, "digest:object-id"],
    });
    expect(record).toEqual({
      v: EXPORT_SCHEMA_VERSION,
      shard: "s",
      lsn: 7,
      at: 1,
      tbl: "kv_versions",
      op: "put",
      key: "k",
      seq: 3,
      slot: 9,
      value: null,
      written_at: 1,
      expires_at: null,
      blob: true,
    });
    expect(JSON.stringify(record)).not.toContain("object-id");
  });

  it("leave out internal tables and physical removals", () => {
    for (const table of ["slots", "kv_commits", "holds", "kv_locks"]) {
      expect(
        toExportRecord("s", { lsn: 1, at: 1, table, op: "put", row: [1] }),
      ).toBeNull();
    }
    expect(
      toExportRecord("s", {
        lsn: 1,
        at: 1,
        table: "kv_versions",
        op: "del",
        row: ["k", 1],
      }),
    ).toBeNull();
  });
});
