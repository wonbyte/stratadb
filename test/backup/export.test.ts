import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { currentLsn } from "../../src/backup/changelog";
import type { Result } from "../../src/core/errors";
import {
  capExportBacklog,
  exportBacklog,
  exportPendingCount,
  EXPORT_SCHEMA_VERSION,
  EXPORTED_TABLES,
  exportRefusal,
  readExportState,
  toExportRecord,
  type ExportRecord,
  type ExportSink,
} from "../../src/backup/export";
import { slotOf } from "../../src/slots/partition";
import type { Shard } from "../../src/shard/shard";
import { directory, resetCluster, shardStub } from "../support/cluster";
import {
  ALL_SLOTS,
  autoKey,
  byCodeUnits,
  call,
  freshShard,
  initialOwner,
  moveSlot,
  present,
  unassignedShard,
  unique,
} from "../support/helpers";
import { alarmRunByHand, runtimeNow } from "../support/clock";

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

/** Hands the shard a binding (or takes it away with null). */
async function bind(shard: ShardStub, sink: ExportSink | null): Promise<void> {
  await runInDurableObject(shard, (instance: Shard) => {
    // A test seam: the shard reads its binding through exportBinding().
    instance["exportBinding"] = () => sink;
    instance["exportRetryAt"] = 0;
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

/** The export's counts, by reading the log: what the cursors must match. */
function scannedCounts(sql: SqlStorage): { pending: number; backlog: number } {
  const count = (where: string): number =>
    sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM changelog
         WHERE lsn > (SELECT exported_lsn FROM export_state) ${where}`,
      )
      .one().n;
  return {
    pending: count(""),
    backlog: count("AND lsn <= (SELECT shipped_lsn FROM backup_state)"),
  };
}

/** A SqlStorage that counts the rows its statements read. */
function counting(sql: SqlStorage): {
  sql: SqlStorage;
  rowsRead: () => number;
} {
  const cursors: { readonly rowsRead: number }[] = [];
  const exec = (query: string, ...bindings: unknown[]) => {
    const cursor = sql.exec(query, ...bindings);
    cursors.push(cursor);
    return cursor;
  };
  // Every other member is the real one.
  const proxy = new Proxy(sql, {
    get(target, property) {
      if (property === "exec") {
        return exec;
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    sql: proxy,
    rowsRead: () => cursors.reduce((n, cursor) => n + cursor.rowsRead, 0),
  };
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
    // Three versions, each once: a version being superseded is logged
    // again (its superseded_seq set), and that is not exported.
    const versions = new Map<string, ExportRecord>();
    for (const record of kv) {
      const id = `${record.key}/${record.seq}`;
      expect(versions.has(id), id).toBe(false);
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
      (instance: Shard) => instance["exportRetryAt"],
    );
    expect(waiting).toBeGreaterThan(runtimeNow());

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

  it("reports a gap at once when nothing is left above its cursor", async () => {
    // Review: records truncated above the cursor (a release from before
    // the export does that) were noticed only at the next write.
    const shard = await freshShard();
    const sink = new FakeSink();
    await bind(shard, sink);
    await writeSome(shard, "gone");
    const top = await runInDurableObject(shard, (_instance: Shard, state) => {
      state.storage.sql.exec("DELETE FROM changelog");
      return currentLsn(state.storage.sql);
    });
    expect(top).toBeGreaterThan(0);
    await runDurableObjectAlarm(shard);
    const after = await runInDurableObject(shard, (_instance: Shard, state) =>
      readExportState(state.storage.sql),
    );
    expect(after.exportedLsn).toBe(top);
    expect(sink.records).toEqual([]);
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

  it("counts what it has not exported from the cursors, not the log", async () => {
    const shard = await freshShard();
    const sink = new FakeSink();
    await bind(shard, sink);
    const check = (): Promise<void> =>
      runInDurableObject(shard, (_instance: Shard, state) => {
        const sql = state.storage.sql;
        const scanned = scannedCounts(sql);
        const probe = counting(sql);
        expect(exportPendingCount(probe.sql)).toBe(scanned.pending);
        expect(exportBacklog(probe.sql)).toBe(scanned.backlog);
        // A few bookkeeping rows, however long the log is.
        expect(probe.rowsRead()).toBeLessThan(10);
      });
    // Turned on and caught up.
    await writeSome(shard, "count-a");
    await runDurableObjectAlarm(shard);
    await check();
    // A stream that refuses records: everything pending, then shipped.
    sink.failing = true;
    await writeSome(shard, "count-b");
    await writeSome(shard, "count-c");
    await check();
    await runDurableObjectAlarm(shard);
    await shard.flushLog();
    await check();
    expect(await logRows(shard)).toBeGreaterThan(20);
    expect((await shard.backupStatus()).exportPendingRecords).toBe(
      await logRows(shard),
    );
    // Part of it skipped by the cap, then the rest sent.
    await runInDurableObject(shard, (_instance: Shard, state) => {
      expect(capExportBacklog(state.storage.sql, 2)).not.toBeNull();
    });
    await writeSome(shard, "count-d");
    await check();
    sink.failing = false;
    await bind(shard, sink);
    await runDurableObjectAlarm(shard);
    await check();
    expect((await shard.backupStatus()).exportPendingRecords).toBe(0);
  });

  it("passes over the rows a slot move brings, and skips no commit for them", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    const moved = unique("moved");
    const slot = slotOf(moved);
    const elsewhere = (prefix: string): string => {
      for (;;) {
        const key = unique(prefix);
        if (slotOf(key) !== slot) {
          return key;
        }
      }
    };
    await target.assignSlots(
      ALL_SLOTS.filter((other) => other !== slot),
      1,
    );
    // Many versions of the moved key, each with its idempotency record.
    for (let i = 0; i < 40; i++) {
      valueOf(await source.putValue(moved, `v${i}`, ANY, autoKey()));
    }
    const sink = new FakeSink();
    await bind(target, sink);
    sink.failing = true;
    await runDurableObjectAlarm(target);
    expect((await target.backupStatus()).exportActive).toBe(true);

    // Commits on the target between the move's pages, and after it.
    const before = elsewhere("before");
    const during = [elsewhere("during"), elsewhere("during")];
    valueOf(await target.putValue(before, "b", ANY, autoKey()));
    await moveSlot(source, target, slot, 2, async () => {
      for (const key of during) {
        valueOf(await target.putValue(key, "d", ANY, autoKey()));
      }
    });
    valueOf(await target.putValue(moved, "after", ANY, autoKey()));
    await target.flushLog();

    // The import is far past the limit, the commits are not: no skip.
    await runInDurableObject(target, (_instance: Shard, state) => {
      const sql = state.storage.sql;
      expect(scannedCounts(sql).backlog).toBeGreaterThan(80);
      expect(exportBacklog(sql)).toBeLessThan(30);
      expect(capExportBacklog(sql, 30)).toBeNull();
    });

    sink.failing = false;
    await bind(target, sink);
    await runDurableObjectAlarm(target);
    const done = await target.backupStatus();
    expect(done.exportedLsn).toBe(done.currentLsn);
    expect(await logRows(target)).toBe(0);
    const kv = sink.records.filter((record) => record.tbl === "kv_versions");
    // Every commit made on the target, once.
    expect(
      kv.map((record) => [record.key, record.value]).sort(byCodeUnits),
    ).toEqual(
      [
        [before, "b"],
        ...during.map((key) => [key, "d"]),
        [moved, "after"],
      ].sort(byCodeUnits),
    );
  });
});

/** Makes the shard's export bounds small (see Shard.exportLimits). */
async function limit(
  shard: ShardStub,
  limits: Partial<{
    backlogRecords: number;
    backlogBytes: number;
    recordsPerRun: number;
    batchesPerRun: number;
  }>,
): Promise<void> {
  await runInDurableObject(shard, (instance: Shard) => {
    const defaults = instance["exportLimits"]();
    instance["exportLimits"] = () => ({ ...defaults, ...limits });
  });
}

/** The cursors and counts the export reports. */
function cursors(shard: ShardStub): Promise<{
  lsn: number;
  shipped: number;
  exported: number;
  backlog: number;
}> {
  return runInDurableObject(shard, (_instance: Shard, state) => {
    const sql = state.storage.sql;
    return {
      lsn: currentLsn(sql),
      shipped: sql
        .exec<{ n: number }>("SELECT shipped_lsn AS n FROM backup_state")
        .one().n,
      exported: readExportState(sql).exportedLsn,
      backlog: exportBacklog(sql),
    };
  });
}

describe("export throughput and its backlog", () => {
  it("keeps up with shipping on a busy shard: one alarm run exports what it ships", async () => {
    const shard = await freshShard();
    const sink = new FakeSink();
    await bind(shard, sink);
    // The first run turns the export on.
    valueOf(await shard.putValue(unique("seed"), "v", ANY, autoKey()));
    await runDurableObjectAlarm(shard);
    const key = unique("busy");
    // More than one run ships (8 segments of 1,000 records).
    for (let i = 0; i < 2_500; i++) {
      valueOf(await shard.putValue(key, `v${i}`, ANY, autoKey()));
    }
    const written = await cursors(shard);
    await runInDurableObject(shard, (_instance: Shard, state) =>
      state.storage.setAlarm(alarmRunByHand()),
    );
    await runDurableObjectAlarm(shard);
    const after = await cursors(shard);
    expect(after.shipped).toBeGreaterThan(0);
    // The stream has everything R2 has: no backlog builds up.
    expect(after.backlog).toBe(0);
    expect(after.exported).toBeGreaterThanOrEqual(after.shipped);
    expect(after.lsn).toBe(written.lsn);
    const versions = sink.records.filter(
      (record) => record.tbl === "kv_versions" && record.key === key,
    );
    expect(versions.length).toBeGreaterThan(0);
  });

  it("comes back at once when a run stops at its budget with records left", async () => {
    const shard = await freshShard();
    const sink = new FakeSink();
    await bind(shard, sink);
    await limit(shard, { batchesPerRun: 1 });
    valueOf(await shard.putValue(unique("seed"), "v", ANY, autoKey()));
    await runDurableObjectAlarm(shard);
    // More than one batch (EXPORT_BATCH_RECORDS) of records.
    const key = unique("budget");
    for (let i = 0; i < 300; i++) {
      valueOf(await shard.putValue(key, `v${i}`, ANY, autoKey()));
    }
    await runDurableObjectAlarm(shard);
    const after = await cursors(shard);
    expect(after.exported).toBeLessThan(after.lsn);
    // Not after the shipping delay: now.
    const [behind, alarm] = await runInDurableObject(
      shard,
      async (instance: Shard, state) =>
        [instance["exportBehind"], await state.storage.getAlarm()] as const,
    );
    expect(behind).toBe(true);
    expect(alarm ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(runtimeNow());
    // And runs until it has caught up.
    for (let run = 0; run < 100; run++) {
      if ((await cursors(shard)).exported === after.lsn) {
        break;
      }
      await runDurableObjectAlarm(shard);
    }
    expect((await cursors(shard)).exported).toBe(after.lsn);
    expect(
      await runInDurableObject(
        shard,
        (instance: Shard) => instance["exportBehind"],
      ),
    ).toBe(false);
  });

  it("never skips a backlog for a stream that takes every send", async () => {
    const shard = await freshShard();
    const sink = new FakeSink();
    await bind(shard, sink);
    await limit(shard, { backlogRecords: 2, backlogBytes: 10 });
    valueOf(await shard.putValue(unique("seed"), "v", ANY, autoKey()));
    await runDurableObjectAlarm(shard);
    const round = unique("healthy");
    await writeSome(shard, round);
    // Shipped before the export's next run: far past both bounds.
    await shard.flushLog();
    expect((await cursors(shard)).backlog).toBeGreaterThan(2);
    await runDurableObjectAlarm(shard);
    const after = await cursors(shard);
    expect(after.exported).toBe(after.lsn);
    // Everything reached the stream: the first write's version too.
    expect(
      sink.records.some(
        (record) => record.tbl === "kv_versions" && record.key === `${round}-a`,
      ),
    ).toBe(true);
  });

  it("skips a failing stream's backlog by its bytes too", async () => {
    const shard = await freshShard();
    const sink = new FakeSink();
    await bind(shard, sink);
    // Far more records allowed than written; few bytes.
    await limit(shard, { backlogRecords: 1_000_000, backlogBytes: 1_000 });
    valueOf(await shard.putValue(unique("seed"), "v", ANY, autoKey()));
    await runDurableObjectAlarm(shard);
    sink.failing = true;
    const key = unique("wide");
    for (let i = 0; i < 3; i++) {
      valueOf(await shard.putValue(key, "x".repeat(600), ANY, autoKey()));
    }
    await runDurableObjectAlarm(shard);
    await shard.flushLog();
    const failed = await cursors(shard);
    expect(failed.backlog).toBeGreaterThan(0);
    expect(failed.backlog).toBeLessThan(20);
    expect(failed.exported).toBeLessThan(failed.shipped);
    // The retry is due: the backlog is past the byte bound, so it is given
    // up (R2 has it), and the stream starts again after it.
    await runInDurableObject(shard, (instance: Shard) => {
      instance["exportRetryAt"] = 1;
    });
    await runDurableObjectAlarm(shard);
    const capped = await cursors(shard);
    expect(capped.exported).toBeGreaterThanOrEqual(failed.shipped);
    expect(capped.backlog).toBe(0);
    expect(
      sink.records.some(
        (record) => record.tbl === "kv_versions" && record.key === key,
      ),
    ).toBe(false);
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
    await runInDurableObject(copy, (instance: Shard) => instance.alarm());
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
    const after = present(keys[0], "a key on the source");
    valueOf(await copy.putValue(after, "promoted", ANY, autoKey()));
    await bind(copy, sink);
    await runDurableObjectAlarm(copy);
    expect(sink.records.length).toBeGreaterThan(0);
    // First the promotion's marker, at the promotion's LSN (see
    // promotion-export.test.ts), then the copy's own commits.
    expect(sink.records[0]).toMatchObject({
      tbl: "promoted",
      shard: COPY,
      source: SOURCE,
      copy: COPY,
      lsn: promoted.currentLsn,
    });
    expect(
      sink.records.slice(1).every((record) => record.lsn > promoted.currentLsn),
    ).toBe(true);
    // The restored versions are not exported again, not even the one the
    // new version supersedes (which logs it again).
    expect(
      sink.records.filter(
        (record) =>
          record.tbl === "kv_versions" &&
          (record.key !== after || record.value !== "promoted"),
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
      instance["exportResidency"] = () => ({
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
      written_by: null,
    });
    expect(JSON.stringify(record)).not.toContain("object-id");
  });

  it("carry the client that wrote a version, an entry or an account", () => {
    const version = toExportRecord("s", {
      lsn: 8,
      at: 1,
      table: "kv_versions",
      op: "put",
      row: ["k", 4, 9, "v", 1, null, null, null, null, "agent"],
    });
    expect(version).toMatchObject({
      key: "k",
      value: "v",
      written_by: "agent",
    });
    const account = toExportRecord("s", {
      lsn: 9,
      at: 1,
      table: "accounts",
      op: "put",
      row: ["a", 9, "user", 0, 0, "agent"],
    });
    expect(account).toMatchObject({ created_by: "agent" });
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
