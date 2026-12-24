import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  BACKUP_RETENTION_MS,
  listSnapshots,
  pruneBackups,
  restoreFromBackup,
  writeSnapshot,
} from "../../src/backup/backup";
import {
  applyRow,
  LOGGED_TABLES,
  readUnshipped,
  type ChangeRecord,
  type ColumnValue,
} from "../../src/backup/changelog";
import type { Result } from "../../src/core/errors";
import {
  SNAPSHOT_EVERY_RECORDS,
  SNAPSHOT_MAX_AGE_MS,
} from "../../src/shard/backup-rpcs";
import type { Shard } from "../../src/shard/shard";
import {
  directory,
  emptyBackups,
  finishRebalance,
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
  present,
  unassignedShard,
  unique,
} from "../support/helpers";
import { alarmRunByHand, runtimeNow, instantBetween } from "../support/clock";

type ShardStub = DurableObjectStub<Shard>;

const REQUEST_ID = "test-request";

beforeEach(emptyBackups);

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}`);
  }
  return result.value;
}

/**
 * A shard that takes no snapshot by itself. Its alarm takes the first one
 * about a second after the first write, so a test about which snapshots
 * there are would depend on how long the machine took to get to it.
 */
async function freshShardWithoutSnapshots(): Promise<ShardStub> {
  const shard = await freshShard();
  await runInDurableObject(shard, (instance: Shard) => {
    Object.assign(instance, { snapshotDue: () => false });
  });
  return shard;
}

/** The name a shard stub was created with (its prefix in the bucket). */
async function nameOf(shard: ShardStub): Promise<string> {
  return (await shard.backupStatus()).shard;
}

/** Reads every row of every logged table, for an exact comparison. */
function dump(shard: ShardStub): Promise<Record<string, ColumnValue[][]>> {
  return runInDurableObject(shard, (_instance: Shard, state) => {
    const tables: Record<string, ColumnValue[][]> = {};
    for (const spec of LOGGED_TABLES) {
      tables[spec.name] = [
        ...state.storage.sql
          .exec(
            `SELECT ${spec.columns.join(", ")} FROM ${spec.name}
             ORDER BY ${spec.primaryKey.join(", ")}`,
          )
          .raw<ColumnValue[]>(),
      ];
    }
    return tables;
  });
}

let transferCounter = 0;

/**
 * Applies a mix of every kind of change the shard supports: key-value
 * writes, overwrites, deletes, a multi-key commit, accounts, transfers, a
 * prepared (undecided) transfer leg and a lost one.
 */
async function writeMixedData(shard: ShardStub, round: string): Promise<void> {
  const any = { kind: "any" } as const;
  for (let index = 0; index < 12; index++) {
    valueOf(
      await shard.putValue(
        `${round}-key-${index}`,
        `v${index}`,
        any,
        autoKey(),
      ),
    );
  }
  valueOf(
    await shard.putValue(`${round}-key-0`, "overwritten", any, autoKey()),
  );
  valueOf(await shard.deleteValue(`${round}-key-1`, any, autoKey()));
  valueOf(
    await shard.commitKeys(
      {
        reads: [],
        writes: [
          { key: `{${round}}:a`, value: "1" },
          { key: `{${round}}:b`, value: "2" },
        ],
        idempotencyKey: `${round}-commit`,
        fingerprint: round,
      },
      REQUEST_ID,
    ),
  );

  valueOf(await shard.createAccount("bank", "system"));
  for (const user of [`${round}-alice`, `${round}-bob`]) {
    valueOf(await shard.createAccount(user, "user"));
    transferCounter += 1;
    valueOf(
      await shard.transfer(
        {
          transferId: `fund-${transferCounter}`,
          fromAccount: "bank",
          toAccount: user,
          amount: 100,
        },
        REQUEST_ID,
      ),
    );
  }
  transferCounter += 1;
  valueOf(
    await shard.transfer(
      {
        transferId: `pay-${transferCounter}`,
        fromAccount: `${round}-alice`,
        toAccount: `${round}-bob`,
        amount: 30,
      },
      REQUEST_ID,
    ),
  );
  valueOf(
    await shard.prepareTransfer(
      {
        transferId: `${round}-held`,
        accountId: `${round}-bob`,
        counterparty: "elsewhere",
        amount: -5,
        attempt: 1,
      },
      REQUEST_ID,
    ),
  ); // A commit that finds its leg neither held nor applied leaves a
  // tombstone (holds.ts lost_legs).
  const lost = await shard.commitTransfer(
    {
      transferId: `${round}-lost`,
      accountId: `${round}-alice`,
      counterparty: "elsewhere",
      amount: 5,
      attempt: 1,
    },
    REQUEST_ID,
  );
  expect(lost.ok ? "ok" : lost.error.code).toBe("transfer_not_prepared");
}

/** Restores `source` into a brand-new shard and returns that shard. */
async function rebuild(
  source: ShardStub,
  target: { lsn?: number; time?: number } = {},
): Promise<ShardStub> {
  const copy = unassignedShard();
  valueOf(await copy.restoreFrom(await nameOf(source), target));
  return copy;
}

async function expectIdentical(
  copy: ShardStub,
  original: ShardStub,
): Promise<void> {
  expect(await copy.digest()).toEqual(await original.digest());
  expect(await dump(copy)).toEqual(await dump(original));
}

describe("change capture", () => {
  it("covers every data table of the shard, column for column", async () => {
    const shard = await freshShard();
    const schema = await runInDurableObject(
      shard,
      (_instance: Shard, state) => {
        const sql = state.storage.sql;
        const internal = new Set([
          "changelog",
          "backup_state",
          "schema_version",
          // Bookkeeping of slot moves, not data (see slot-moves.ts).
          "slot_moves",
          "slot_dirty",
          // Slots held in part, for placements (ownership.ts): travel
          // with slot moves, like slot_moves are not restored.
          "slot_prefixes",
          // Which promotions this shard went through (see promotion.ts).
          "promotions",
          "ended_promotions",
          "reopened_promotions",
          // Where an unfinished snapshot stands (see backup.ts).
          "snapshot_progress",
          // R2 objects of large values waiting to be deleted (kv.ts).
          "blob_trash",
          "blob_heirs",
          // The cursor of the export to a pipeline stream (export.ts).
          "export_state",
          // Slot-move imports the export passes over (export.ts).
          "export_imports",
          // Promotion markers waiting for the export (export.ts).
          "export_markers",
          // The operator's feed settings, as the Directory handed them
          // (feeds.ts): the Directory keeps the authoritative copy.
          "feed_config",
          // The kill switch's suspensions, as the Directory handed them
          // (shard/suspensions.ts): the Budget objects keep the
          // authoritative copy, and a restore leaves them in place.
          "client_suspensions",
          "suspension_held",
          // Agents' branches (branches.ts): scratch overlays, never
          // backed up, dropped with their slot (THREAT-MODEL.md, I68).
          "kv_branches",
          "kv_branch_keys",
          // An undo's summary beside its commit record (kv.ts keepNote):
          // a replay without it plans again, which writes nothing.
          "kv_commit_notes",
          // Which branch an Idempotency-Key made (branches.ts): a request
          // sent again after a restore makes a new branch.
          "kv_branch_requests",
          // Holds on keys a change set staged as absent (kv.ts
          // holdAbsent): this shard's own garbage collection, so a
          // restored copy has none, and its change sets refuse rather
          // than guess.
          "kv_absent_holds",
          // The search index and its cursor (search-index.ts): derived
          // from the data, and rebuilt from it after a restore.
          "search_state",
          "search_prefixes",
          "search_docs",
          "search_fts",
          "search_fts_config",
          "search_fts_data",
          "search_fts_docsize",
          "search_fts_idx",
          "search_vector_queue",
          // The cursor, imports and markers of the change push (push.ts).
          "push_state",
          "push_imports",
          "push_markers",
        ]);
        const tables = sql
          .exec<{
            name: string;
          }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
          )
          .toArray()
          .map((row) => row.name)
          .filter((name) => !internal.has(name));
        return tables.map((name) => ({
          name,
          columns: sql
            .exec<{ name: string }>(
              `SELECT name FROM pragma_table_info('${name}')`,
            )
            .toArray()
            .map((row) => row.name),
          triggers: sql
            .exec<{
              n: number;
            }>(
              "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND name LIKE '%\\_log\\_%' ESCAPE '\\'",
              name,
            )
            .one().n,
        }));
      },
    );
    // A table missing from LOGGED_TABLES would be silently absent from
    // every backup. This fails the moment one is added without it.
    expect(schema.map((table) => table.name)).toEqual(
      LOGGED_TABLES.map((spec) => spec.name).sort(),
    );
    for (const table of schema) {
      const spec = LOGGED_TABLES.find((spec) => spec.name === table.name);
      expect(table.columns, table.name).toEqual(spec?.columns);
      expect(table.triggers, table.name).toBe(3);
    }
  });

  it("logs each change with the next LSN, in the same transaction", async () => {
    const shard = await freshShard();
    const before = (await shard.backupStatus()).currentLsn;
    valueOf(await shard.putValue("k", "v", { kind: "any" }, autoKey()));
    const after = (await shard.backupStatus()).currentLsn;
    // One key version, the slot's sequence row, and the idempotency record.
    expect(after).toBe(before + 3);
  });

  it("logs nothing for a transaction that rolled back", async () => {
    const shard = await freshShard();
    valueOf(await shard.createAccount("alice", "user"));
    valueOf(await shard.createAccount("bob", "user"));
    const before = (await shard.backupStatus()).currentLsn;
    const failed = await shard.transfer(
      {
        transferId: "t1",
        fromAccount: "alice",
        toAccount: "bob",
        amount: 5,
      },
      REQUEST_ID,
    );
    expect(failed.ok).toBe(false);
    expect((await shard.backupStatus()).currentLsn).toBe(before);
  });

  it("keeps LSNs gap-free and in order", async () => {
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    const records = await runInDurableObject(shard, (_instance: Shard, state) =>
      readUnshipped(state.storage.sql, 100_000, Number.MAX_SAFE_INTEGER),
    );
    // Shipping may already have taken a prefix; what remains is contiguous.
    const lsns = records.map((record) => record.lsn);
    for (let index = 1; index < lsns.length; index++) {
      expect(lsns[index]).toBe((lsns[index - 1] as number) + 1);
    }
  });
});

describe("log shipping", () => {
  it("ships pending records from the alarm and then holds none", async () => {
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    // The write armed the alarm; run it now instead of waiting.
    await runDurableObjectAlarm(shard);
    await shard.flushLog();
    const status = await shard.backupStatus();
    expect(status.pendingRecords).toBe(0);
    expect(status.shippedLsn).toBe(status.currentLsn);

    const listed = await env.BACKUPS.list({
      prefix: `shards/${status.shard}/log/`,
    });
    expect(listed.objects.length).toBeGreaterThan(0);
  });

  it("keeps unshipped records across an eviction", async () => {
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    const pending = (await shard.backupStatus()).pendingRecords;
    await evictDurableObject(shard);
    const after = await shard.backupStatus();
    // Nothing is lost: each record is either still pending or shipped.
    expect(after.pendingRecords + after.shippedLsn).toBeGreaterThanOrEqual(
      pending,
    );
    await shard.flushLog();
    await expectIdentical(await rebuild(shard), shard);
  });

  it("arms the alarm on a write, so shipping needs no other trigger", async () => {
    const shard = await freshShard();
    valueOf(await shard.putValue("k", "v", { kind: "any" }, autoKey()));
    const alarm = await runInDurableObject(shard, (_instance: Shard, state) =>
      state.storage.getAlarm(),
    );
    expect(alarm).not.toBeNull();
  });
});

describe("rebuilding a shard from R2 alone", () => {
  it("matches the original exactly, from the log only", async () => {
    const shard = await freshShardWithoutSnapshots();
    await writeMixedData(shard, "r1");
    await shard.flushLog();

    const copy = unassignedShard();
    const report = valueOf(await copy.restoreFrom(await nameOf(shard), {}));
    expect(report.snapshotStartLsn).toBeNull();
    expect(report.restoredLsn).toBe((await shard.backupStatus()).currentLsn);
    await expectIdentical(copy, shard);
  });

  it("matches the original exactly, from a snapshot plus the log after it", async () => {
    const shard = await freshShardWithoutSnapshots();
    await writeMixedData(shard, "r1");
    const manifest = valueOf(await shard.takeSnapshot());
    await writeMixedData(shard, "r2");
    await shard.flushLog();

    const copy = unassignedShard();
    const report = valueOf(await copy.restoreFrom(await nameOf(shard), {}));
    expect(report.snapshotStartLsn).toBe(manifest.startLsn);
    expect(report.snapshotRows).toBe(manifest.rows);
    // Only the changes after the snapshot had to be replayed.
    expect(report.replayedRecords).toBe(
      (await shard.backupStatus()).currentLsn - manifest.startLsn,
    );
    await expectIdentical(copy, shard);
  });

  it("gives a copy that works: same values, balances and audit", async () => {
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    await shard.flushLog();
    const copy = await rebuild(shard);

    expect(valueOf(await copy.getValue("r1-key-0", null)).value).toBe(
      "overwritten",
    );
    expect(valueOf(await copy.getValue("r1-key-1", null)).value).toBeNull();
    expect(valueOf(await copy.getAccount("r1-alice")).balance).toBe(70);
    expect(await copy.auditLedger()).toEqual(await shard.auditLedger());
    // Old versions came along, so snapshot reads work on the copy too.
    const original = valueOf(await shard.readKeys(["r1-key-0"], null));
    const first = valueOf(
      await copy.readKeys(["r1-key-0"], original.snapshot - 1),
    );
    expect(first.items[0]?.value).toBe("v0");
  });

  it("is exact even when the snapshot was taken while writes went on", async () => {
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    const name = await nameOf(shard);

    // Take the snapshot through a bucket that changes the data during
    // every upload: pages then reflect different moments (a fuzzy
    // snapshot), which is exactly what happens on a busy shard.
    let writesDuringSnapshot = 0;
    await runInDurableObject(shard, async (instance: Shard, state) => {
      const meddling: R2Bucket = Object.create(env.BACKUPS) as R2Bucket;
      meddling.put = (async (key: string, value: string) => {
        writesDuringSnapshot += 1;
        instance.putValue(
          `during-${writesDuringSnapshot}`,
          "x",
          {
            kind: "any",
          },
          autoKey(),
        );
        instance.deleteValue("r1-key-2", { kind: "any" }, autoKey());
        instance.putValue(
          "r1-key-3",
          `changed-${writesDuringSnapshot}`,
          {
            kind: "any",
          },
          autoKey(),
        );
        return env.BACKUPS.put(key, value);
      }) as R2Bucket["put"];
      await writeSnapshot(meddling, name, state.storage.sql);
    });
    expect(writesDuringSnapshot).toBeGreaterThan(3);
    await writeMixedData(shard, "r2");
    await shard.flushLog();

    const copy = unassignedShard();
    const report = valueOf(await copy.restoreFrom(name, {}));
    expect(report.snapshotStartLsn).not.toBeNull();
    await expectIdentical(copy, shard);
  });

  it("copes with overlapping log segments left by a crash mid-shipping", async () => {
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    const name = await nameOf(shard);
    // A shipping run uploaded the first few records and then died before
    // it could remove them locally.
    await runInDurableObject(shard, async (_instance: Shard, state) => {
      const head = readUnshipped(state.storage.sql, 5, Number.MAX_SAFE_INTEGER);
      const first = head[0] as ChangeRecord;
      const last = head.at(-1) as ChangeRecord;
      const pad = (lsn: number): string => String(lsn).padStart(16, "0");
      await env.BACKUPS.put(
        `shards/${name}/log/${pad(first.lsn)}-${pad(last.lsn)}.ndjson`,
        head.map((record) => `${JSON.stringify(record)}\n`).join(""),
      );
    });
    // The next run starts from the same LSN and uploads a longer segment.
    await shard.flushLog();
    await expectIdentical(await rebuild(shard), shard);
  });

  it("refuses a backup with a hole in the log", async () => {
    const shard = await freshShard();
    for (let batch = 0; batch < 3; batch++) {
      valueOf(
        await shard.putValue(`k${batch}`, "v", { kind: "any" }, autoKey()),
      );
      await shard.flushLog();
    }
    const name = await nameOf(shard);
    const { objects } = await env.BACKUPS.list({
      prefix: `shards/${name}/log/`,
    });
    expect(objects.length).toBeGreaterThanOrEqual(3);
    // Lose a segment from the middle.
    await env.BACKUPS.delete(present(objects[1], "a second log segment").key);

    const result = await unassignedShard().restoreFrom(name, {});
    expect(result.ok === false && result.error.code).toBe("backup_incomplete");
  });

  it("lets only one of two concurrent restores into the same shard run", async () => {
    const source = await freshShard();
    await writeMixedData(source, "r1");
    await source.flushLog();
    const name = await nameOf(source);
    const target = unassignedShard();
    const results = await Promise.all([
      target.restoreFrom(name, {}),
      target.restoreFrom(name, {}),
    ]);
    expect(
      results.map((result) => (result.ok ? "ok" : result.error.code)).sort(),
    ).toEqual(["ok", "restore_target_not_empty"]);
    await expectIdentical(target, source);
  });

  it("refuses to restore over a shard that already holds data", async () => {
    const source = await freshShard();
    await writeMixedData(source, "r1");
    await source.flushLog();
    const occupied = await freshShard();
    const result = await occupied.restoreFrom(await nameOf(source), {});
    expect(result.ok === false && result.error.code).toBe(
      "restore_target_not_empty",
    );
  });

  it("restores nothing from a shard that has no backup", async () => {
    const copy = unassignedShard();
    const report = valueOf(await copy.restoreFrom(unique("never-existed"), {}));
    expect(report).toEqual({
      snapshotStartLsn: null,
      snapshotRows: 0,
      replayedRecords: 0,
      restoredLsn: 0,
      replacedAt: null,
    });
  });
});

describe("point-in-time restore", () => {
  it("rebuilds the shard as of an earlier LSN", async () => {
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    const then = (await shard.backupStatus()).currentLsn;
    const dumpThen = await dump(shard);
    const digestThen = await shard.digest();

    await writeMixedData(shard, "r2");
    valueOf(await shard.deleteValue("r1-key-5", { kind: "any" }, autoKey()));
    await shard.flushLog();

    const copy = await rebuild(shard, { lsn: then });
    expect(await copy.digest()).toEqual(digestThen);
    expect(await dump(copy)).toEqual(dumpThen);
    // The later changes are not there.
    expect(valueOf(await copy.getValue("r2-key-0", null)).value).toBeNull();
    expect(valueOf(await copy.getValue("r1-key-5", null)).value).toBe("v5");
  });

  it("uses only a snapshot that ended before the target", async () => {
    const shard = await freshShardWithoutSnapshots();
    await writeMixedData(shard, "r1");
    const early = valueOf(await shard.takeSnapshot());
    await writeMixedData(shard, "r2");
    const then = (await shard.backupStatus()).currentLsn;
    const dumpThen = await dump(shard);
    await writeMixedData(shard, "r3");
    // A later snapshot exists but describes a state after the target.
    valueOf(await shard.takeSnapshot());
    await shard.flushLog();

    const copy = unassignedShard();
    const report = valueOf(
      await copy.restoreFrom(await nameOf(shard), { lsn: then }),
    );
    expect(report.snapshotStartLsn).toBe(early.startLsn);
    expect(report.restoredLsn).toBe(then);
    expect(await dump(copy)).toEqual(dumpThen);
  });

  it("rebuilds the shard as of a point in time", async () => {
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    const dumpThen = await dump(shard);
    // Real time has to pass: record timestamps come from the clock.
    const time = await instantBetween();
    await writeMixedData(shard, "r2");
    await shard.flushLog();

    const copy = await rebuild(shard, { time });
    expect(await dump(copy)).toEqual(dumpThen);
  });

  it("restores to the empty state for an LSN of zero", async () => {
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    await shard.flushLog();
    const copy = await rebuild(shard, { lsn: 0 });
    const tables = await dump(copy);
    expect(Object.values(tables).every((rows) => rows.length === 0)).toBe(true);
  });
});

describe("snapshots", () => {
  it("records start and end LSNs and is listed once complete", async () => {
    const shard = await freshShardWithoutSnapshots();
    await writeMixedData(shard, "r1");
    const manifest = valueOf(await shard.takeSnapshot());
    expect(manifest.endLsn).toBeGreaterThanOrEqual(manifest.startLsn);
    expect(manifest.rows).toBeGreaterThan(20);
    expect(await listSnapshots(env.BACKUPS, await nameOf(shard))).toEqual([
      manifest,
    ]);
    // A complete snapshot implies the log up to its end is in R2.
    const status = await shard.backupStatus();
    expect(status.shippedLsn).toBeGreaterThanOrEqual(manifest.endLsn);
    expect(status.snapshotLsn).toBe(manifest.endLsn);
  });

  it("ignores a snapshot that has no manifest (it never completed)", async () => {
    const shard = await freshShardWithoutSnapshots();
    await writeMixedData(shard, "r1");
    const manifest = valueOf(await shard.takeSnapshot());
    await shard.flushLog();
    const name = await nameOf(shard);
    await env.BACKUPS.delete(
      `shards/${name}/snapshots/${manifest.id}/manifest.json`,
    );

    const copy = unassignedShard();
    const report = valueOf(await copy.restoreFrom(name, {}));
    // Fell back to the log alone, and is still exact.
    expect(report.snapshotStartLsn).toBeNull();
    await expectIdentical(copy, shard);
  });

  it("gives every snapshot its own directory, even at the same LSN", async () => {
    const shard = await freshShardWithoutSnapshots();
    await writeMixedData(shard, "r1");
    await shard.flushLog();
    const first = valueOf(await shard.takeSnapshot());
    const second = valueOf(await shard.takeSnapshot());
    expect(second.startLsn).toBe(first.startLsn);
    expect(second.id).not.toBe(first.id);
    expect(await listSnapshots(env.BACKUPS, await nameOf(shard))).toHaveLength(
      2,
    );
    await expectIdentical(await rebuild(shard), shard);
  });

  it("refuses a second snapshot while one is running", async () => {
    const shard = await freshShardWithoutSnapshots();
    await writeMixedData(shard, "r1");
    const results = await Promise.all([
      shard.takeSnapshot(),
      shard.takeSnapshot(),
    ]);
    const codes = results.map((result) =>
      result.ok ? "ok" : result.error.code,
    );
    expect(codes.sort()).toEqual(["ok", "snapshot_in_progress"]);
  });

  it("does not snapshot again within the minimum interval", async () => {
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    valueOf(await shard.takeSnapshot());
    // Plenty of changes since, but the last snapshot was just now.
    await runInDurableObject(shard, (_instance: Shard, state) => {
      state.storage.sql.exec(
        "UPDATE backup_state SET snapshot_lsn = ?",
        -SNAPSHOT_EVERY_RECORDS,
      );
    });
    await runDurableObjectAlarm(shard);
    expect(await listSnapshots(env.BACKUPS, await nameOf(shard))).toHaveLength(
      1,
    );
  });

  it("is taken by the alarm once enough has changed", async () => {
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    // Pretend the last snapshot was a long time (many records) ago.
    await runInDurableObject(shard, (_instance: Shard, state) => {
      state.storage.sql.exec(
        "UPDATE backup_state SET snapshot_lsn = ?",
        -SNAPSHOT_EVERY_RECORDS,
      );
    });
    await runDurableObjectAlarm(shard);
    const snapshots = await listSnapshots(env.BACKUPS, await nameOf(shard));
    expect(snapshots).toHaveLength(1);
    await expectIdentical(await rebuild(shard), shard);
  });

  it("carries an unfinished snapshot over into later alarm runs, even after an eviction", async () => {
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    const name = await nameOf(shard);
    // Two parts now, the rest later: as when a large shard's snapshot
    // does not fit one alarm run.
    const partial = await runInDurableObject(shard, (_instance: Shard, state) =>
      writeSnapshot(env.BACKUPS, name, state.storage.sql, 2),
    );
    expect(partial).toBeNull();
    expect(await listSnapshots(env.BACKUPS, name)).toEqual([]);
    // Writes go on meanwhile, and the object is evicted.
    await writeMixedData(shard, "r2");
    await evictDurableObject(shard);

    for (let run = 0; run < 5; run++) {
      if ((await listSnapshots(env.BACKUPS, name)).length > 0) break;
      await runDurableObjectAlarm(shard);
    }
    const [manifest] = await listSnapshots(env.BACKUPS, name);
    expect(manifest?.parts).toBeGreaterThan(2);
    await shard.flushLog();
    const copy = unassignedShard();
    const report = valueOf(await copy.restoreFrom(name, {}));
    expect(report.snapshotStartLsn).toBe(manifest?.startLsn);
    await expectIdentical(copy, shard);
  });

  it("finishes an unfinished snapshot when one is asked for", async () => {
    const shard = await freshShardWithoutSnapshots();
    await writeMixedData(shard, "r1");
    const name = await nameOf(shard);
    await runInDurableObject(shard, (_instance: Shard, state) =>
      writeSnapshot(env.BACKUPS, name, state.storage.sql, 1),
    );
    const manifest = valueOf(await shard.takeSnapshot());
    // The same snapshot, finished, not a second one.
    expect(await listSnapshots(env.BACKUPS, name)).toEqual([manifest]);
    await expectIdentical(await rebuild(shard), shard);
  });

  it("restoreFromBackup can be driven directly against any database", async () => {
    // The restore logic does not depend on being inside a particular
    // shard: here it rebuilds into another object's storage by hand.
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    await shard.flushLog();
    const name = await nameOf(shard);
    const copy = unassignedShard();
    const report = await runInDurableObject(copy, (_instance: Shard, state) =>
      restoreFromBackup(
        env.BACKUPS,
        name,
        state.storage.sql,
        (apply) => state.storage.transactionSync(apply),
        {},
      ),
    );
    expect(report.restoredLsn).toBe((await shard.backupStatus()).currentLsn);
    expect(await dump(copy)).toEqual(await dump(shard));
  });

  it("refuses a state replaced longer ago than the retention window", async () => {
    // Its large values' R2 objects are deleted BLOB_GRACE_MS after they
    // were replaced, so a restore to it could miss them.
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    await shard.flushLog();
    const point = (await shard.backupStatus()).currentLsn;
    await writeMixedData(shard, "r2");
    await shard.flushLog();
    const name = await nameOf(shard);
    const restore = (now: number) =>
      runInDurableObject(unassignedShard(), (_instance: Shard, state) =>
        restoreFromBackup(
          env.BACKUPS,
          name,
          state.storage.sql,
          (apply) => state.storage.transactionSync(apply),
          { lsn: point },
          undefined,
          now,
        ).then(
          (report) => report.restoredLsn,
          (error: unknown) => (error as { code?: string }).code,
        ),
      );
    const replacedAt = runtimeNow();
    // Inside the window (the state was replaced just now): restorable.
    expect(await restore(replacedAt + BACKUP_RETENTION_MS - 60_000)).toBe(
      point,
    );
    // Its log is all there, but the state was replaced too long ago.
    expect(await restore(replacedAt + BACKUP_RETENTION_MS + 60_000)).toBe(
      "backup_incomplete",
    );
    // The newest state was never replaced: always restorable.
    const newest = await runInDurableObject(
      unassignedShard(),
      (_instance: Shard, state) =>
        restoreFromBackup(
          env.BACKUPS,
          name,
          state.storage.sql,
          (apply) => state.storage.transactionSync(apply),
          {},
          undefined,
          replacedAt + 10 * BACKUP_RETENTION_MS,
        ),
    );
    expect(newest.restoredLsn).toBe((await shard.backupStatus()).currentLsn);
  });
});

describe("a whole cluster", () => {
  it("can have every shard rebuilt after rebalancing and cross-shard transfers", async () => {
    await resetCluster();
    // Real traffic through the Worker: keys, accounts on several shards,
    // transfers between them (two-phase commit), then a rebalance.
    for (let index = 0; index < 40; index++) {
      const put = await call(`/kv/cluster-key-${index}`, {
        method: "PUT",
        body: `value-${index}`,
      });
      await put.body?.cancel();
    }
    const accounts = Array.from({ length: 8 }, (_, index) => `acct-${index}`);
    await (
      await callJson("PUT", "/ledger/accounts/bank", { kind: "system" })
    ).body?.cancel();
    for (const account of accounts) {
      await (
        await callJson("PUT", `/ledger/accounts/${account}`, {})
      ).body?.cancel();
      const funded = await callJson(
        "POST",
        "/ledger/transfers",
        { fromAccount: "bank", toAccount: account, amount: 100 },
        { "idempotency-key": `fund-${account}` },
      );
      expect(funded.status).toBe(201);
      await funded.body?.cancel();
    }
    for (const [index, account] of accounts.entries()) {
      const to = accounts[(index + 3) % accounts.length] as string;
      const paid = await callJson(
        "POST",
        "/ledger/transfers",
        { fromAccount: account, toAccount: to, amount: 10 + index },
        { "idempotency-key": `pay-${account}` },
      );
      expect(paid.status).toBe(201);
      await paid.body?.cancel();
    }
    await planRebalance(5);
    await finishRebalance();
    expect((await status()).moves).toEqual([]);
    await directory().getMap();

    for (const name of [
      "shard-0",
      "shard-1",
      "shard-2",
      "shard-3",
      "shard-4",
    ]) {
      const original = shardStub(name);
      await original.flushLog();
      const copy = shardStub(`${name}-rebuilt`);
      valueOf(await copy.restoreFrom(name, {}));
      expect(await copy.digest(), name).toEqual(await original.digest());
      expect(await copy.auditLedger(), name).toEqual(
        await original.auditLedger(),
      );
    }
  }, 60_000);
});

describe("backup routes", () => {
  it("snapshots a shard and restores it into a new one over HTTP", async () => {
    const source = unique("src-shard");
    const shard = env.SHARD.getByName(source);
    await shard.assignSlots([1, 2, 3], 1);
    await writeMixedDataInSlots(shard);

    const snapshot = await call(`/admin/shards/${source}/snapshot`, {
      method: "POST",
    });
    expect(snapshot.status).toBe(201);
    expect(await snapshot.json()).toMatchObject({
      startLsn: expect.any(Number),
    });

    const target = unique("dst-shard");
    const restore = await callJson("POST", `/admin/shards/${target}/restore`, {
      from: source,
    });
    expect(restore.status).toBe(200);
    expect(await restore.json()).toMatchObject({
      restoredLsn: expect.any(Number),
    });

    const [original, copy] = await Promise.all(
      [source, target].map(async (name) => {
        const response = await call(`/admin/shards/${name}/backup?digest=true`);
        expect(response.status).toBe(200);
        return response.json<{ digest: unknown; status: { shard: string } }>();
      }),
    );
    expect(copy?.digest).toEqual(original?.digest);
    expect(copy?.status.shard).toBe(target);
    expect(copy?.digest).not.toBeNull();

    // Without ?digest=true the status comes without the expensive scan.
    const plain = await call(`/admin/shards/${target}/backup`);
    expect((await plain.json<{ digest: unknown }>()).digest).toBeNull();

    const again = await callJson("POST", `/admin/shards/${target}/restore`, {
      from: source,
    });
    expect(again.status).toBe(409);
    await again.body?.cancel();

    // A drill discards its copy afterwards; the name is then empty and
    // can be restored into again. A live shard cannot be discarded.
    const discard = await call(`/admin/shards/${target}/restore`, {
      method: "DELETE",
    });
    expect(discard.status).toBe(204);
    const emptied = await call(`/admin/shards/${target}/backup?digest=true`);
    const { digest } = await emptied.json<{
      digest: { tables: Record<string, { rows: number }> };
    }>();
    expect(
      Object.values(digest.tables).every((table) => table.rows === 0),
    ).toBe(true);
    const redo = await callJson("POST", `/admin/shards/${target}/restore`, {
      from: source,
    });
    expect(redo.status).toBe(200);
    await redo.body?.cancel();
    for (const name of [source, "shard-0"]) {
      const refused = await call(`/admin/shards/${name}/restore`, {
        method: "DELETE",
      });
      expect(refused.status, name).toBe(400);
      await refused.body?.cancel();
    }
    expect((await shard.backupStatus()).currentLsn).toBeGreaterThan(0);
  });

  it.each([
    ["a missing source", {}],
    ["a malformed source", { from: "not valid" }],
    ["a negative lsn", { from: "s", lsn: -1 }],
    ["a string time", { from: "s", time: "yesterday" }],
  ])("answers 400 for a restore with %s", async (_label, body) => {
    const response = await callJson(
      "POST",
      `/admin/shards/${unique("dst")}/restore`,
      body,
    );
    expect(response.status).toBe(400);
    await response.body?.cancel();
  });

  it("answers 400 for a malformed shard name and 404 for an unknown action", async () => {
    const badName = await call("/admin/shards/bad%20name/backup");
    expect(badName.status).toBe(400);
    await badName.body?.cancel();
    const unknown = await call(`/admin/shards/${unique("s")}/nothing`);
    expect(unknown.status).toBe(404);
    await unknown.body?.cancel();
  });
});

/** A small data set confined to the slots the shard was assigned. */
async function writeMixedDataInSlots(shard: ShardStub): Promise<void> {
  const any = { kind: "any" } as const;
  let written = 0;
  for (let index = 0; written < 10; index++) {
    const result = await shard.putValue(
      `routed-${index}`,
      `v${index}`,
      any,
      autoKey(),
    );
    if (result.ok) {
      written += 1;
    }
  }
}

describe("restore safety", () => {
  it("never stops in the middle of a source transaction", async () => {
    const shard = await freshShard();
    valueOf(await shard.putValue("before", "v", { kind: "any" }, autoKey()));
    const before = (await shard.backupStatus()).currentLsn;
    valueOf(
      await shard.commitKeys(
        {
          reads: [],
          writes: [
            { key: "{pair}:a", value: "1" },
            { key: "{pair}:b", value: "2" },
          ],
          idempotencyKey: unique("pair"),
          fingerprint: "pair",
        },
        REQUEST_ID,
      ),
    );
    const after = (await shard.backupStatus()).currentLsn;
    expect(after - before).toBeGreaterThan(2);
    await shard.flushLog();

    // Every LSN strictly inside the commit restores to the state before it.
    for (let lsn = before + 1; lsn < after; lsn++) {
      const copy = unassignedShard();
      const report = valueOf(
        await copy.restoreFrom(await nameOf(shard), { lsn }),
      );
      expect(report.restoredLsn).toBe(before);
      expect(valueOf(await copy.getValue("{pair}:a", null)).value).toBeNull();
      expect(valueOf(await copy.getValue("{pair}:b", null)).value).toBeNull();
    }
    const whole = await rebuild(shard, { lsn: after });
    expect(valueOf(await whole.getValue("{pair}:b", null)).value).toBe("2");
  });

  it("marks transaction ends in the shipped log", async () => {
    const shard = await freshShard();
    const before = (await shard.backupStatus()).currentLsn;
    valueOf(await shard.createAccount("bank", "system"));
    valueOf(await shard.createAccount("alice", "user"));
    valueOf(
      await shard.transfer(
        {
          transferId: unique("t"),
          fromAccount: "bank",
          toAccount: "alice",
          amount: 5,
        },
        REQUEST_ID,
      ),
    );
    const records = await runInDurableObject(shard, (_instance: Shard, state) =>
      readUnshipped(state.storage.sql, 1_000, 1_000_000),
    );
    const transfer = records.filter((record) => record.lsn > before + 2);
    expect(transfer.length).toBeGreaterThan(1);
    expect(transfer.at(-1)?.txnEnd).toBeUndefined();
    expect(transfer.slice(0, -1).every((r) => r.txnEnd === false)).toBe(true);
  });

  it("refuses an LSN beyond the end of the log in R2", async () => {
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    await shard.flushLog();
    const end = (await shard.backupStatus()).currentLsn;
    const copy = unassignedShard();
    const result = await copy.restoreFrom(await nameOf(shard), {
      lsn: end + 10,
    });
    expect(result.ok === false && result.error.code).toBe("backup_incomplete");

    // The failed restore can be run again into the same shard.
    valueOf(await copy.restoreFrom(await nameOf(shard), { lsn: end }));
    await expectIdentical(copy, shard);
  });

  it("does not let a failed restore be finished from another source", async () => {
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    await shard.flushLog();
    const copy = unassignedShard();
    const failed = await copy.restoreFrom(await nameOf(shard), { lsn: 10_000 });
    expect(failed.ok).toBe(false);
    const other = await copy.restoreFrom(unique("other"), {});
    expect(other.ok === false && other.error.code).toBe(
      "restore_target_not_empty",
    );
  });

  it("reports a missing snapshot part as an incomplete backup", async () => {
    const shard = await freshShardWithoutSnapshots();
    await writeMixedData(shard, "r1");
    const manifest = valueOf(await shard.takeSnapshot());
    await shard.flushLog();
    await env.BACKUPS.delete(
      `shards/${await nameOf(shard)}/snapshots/${manifest.id}/part-0000000000000000.ndjson`,
    );
    const result = await unassignedShard().restoreFrom(await nameOf(shard), {});
    expect(result.ok === false && result.error.code).toBe("backup_incomplete");
  });

  it("reports a malformed snapshot part as an incomplete backup", async () => {
    const shard = await freshShardWithoutSnapshots();
    await writeMixedData(shard, "r1");
    const manifest = valueOf(await shard.takeSnapshot());
    await shard.flushLog();
    await env.BACKUPS.put(
      `shards/${await nameOf(shard)}/snapshots/${manifest.id}/part-0000000000000000.ndjson`,
      '{"table":\n',
    );
    const result = await unassignedShard().restoreFrom(await nameOf(shard), {});
    expect(result.ok === false && result.error.code).toBe("backup_incomplete");
  });

  it("reports a snapshot part missing rows as an incomplete backup", async () => {
    const shard = await freshShardWithoutSnapshots();
    await writeMixedData(shard, "r1");
    const manifest = valueOf(await shard.takeSnapshot());
    await shard.flushLog();
    const key = `shards/${await nameOf(shard)}/snapshots/${manifest.id}/part-0000000000000000.ndjson`;
    const lines = (await (await env.BACKUPS.get(key))?.text())
      ?.split("\n")
      .filter((line) => line.length > 0);
    expect(lines?.length).toBeGreaterThan(1);
    // One whole row lost: every line still parses.
    await env.BACKUPS.put(key, `${lines?.slice(1).join("\n")}\n`);
    const result = await unassignedShard().restoreFrom(await nameOf(shard), {});
    expect(result.ok === false && result.error.code).toBe("backup_incomplete");
  });

  it("reports a malformed log segment as an incomplete backup", async () => {
    const shard = await freshShard();
    for (let batch = 0; batch < 3; batch++) {
      valueOf(
        await shard.putValue(`k${batch}`, "v", { kind: "any" }, autoKey()),
      );
      await shard.flushLog();
    }
    const name = await nameOf(shard);
    const { objects } = await env.BACKUPS.list({
      prefix: `shards/${name}/log/`,
    });
    await env.BACKUPS.put(
      present(objects[1], "a second log segment").key,
      "not json\n",
    );
    const result = await unassignedShard().restoreFrom(name, {});
    expect(result.ok === false && result.error.code).toBe("backup_incomplete");
  });

  it("leaves a restored copy inert: it ships nothing and settles no holds", async () => {
    const source = await freshShard();
    await writeMixedData(source, "r1"); // Includes an undecided hold.
    await source.flushLog();
    const copy = await rebuild(source);
    const status = await copy.backupStatus();
    expect(status.restoredFrom).toBe(await nameOf(source));
    expect(status.pendingRecords).toBe(0);

    await runInDurableObject(copy, async (_instance: Shard, state) => {
      await state.storage.sql.exec("UPDATE holds SET check_at = 0");
      await state.storage.setAlarm(alarmRunByHand());
    });
    await runDurableObjectAlarm(copy);
    expect((await copy.auditLedger()).pendingHolds).toBe(1);
    const shipped = await env.BACKUPS.list({
      prefix: `shards/${await nameOf(copy)}/`,
    });
    expect(shipped.objects).toEqual([]);
  });

  it("digests a copy at the source LSN it was restored to", async () => {
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    await shard.flushLog();
    const copy = await rebuild(shard);
    const digest = await copy.digest();
    expect(digest.lsn).toBe((await shard.backupStatus()).currentLsn);
    expect(digest).toEqual(await shard.digest());
  });

  it("applies row images from before a column was added", async () => {
    const shard = unassignedShard();
    await runInDurableObject(shard, (_instance: Shard, state) => {
      // A holds row as logged before migration 6 added `attempt`.
      state.storage.transactionSync(() =>
        applyRow(state.storage.sql, {
          table: "holds",
          row: ["alice", "t1", 3, "bob", -5, 0],
        }),
      );
      const row = state.storage.sql
        .exec<{ attempt: number }>("SELECT attempt FROM holds")
        .one();
      expect(row.attempt).toBe(1);
      expect(() =>
        applyRow(state.storage.sql, {
          table: "holds",
          row: ["alice", "t1", 3, "bob", -5, 0, 1, null, null, "extra"],
        }),
      ).toThrow(/holds/);
    });
  });

  it("refuses to restore into a name the shard map uses", async () => {
    const response = await callJson("POST", "/admin/shards/shard-9/restore", {
      from: "shard-0",
    });
    expect(response.status).toBe(400);
    await response.body?.cancel();
  });

  it("takes the first snapshot as soon as there is data", async () => {
    const shard = await freshShard();
    valueOf(await shard.putValue("k", "v", { kind: "any" }, autoKey()));
    await runDurableObjectAlarm(shard);
    expect((await shard.backupStatus()).snapshotLsn).toBeGreaterThan(0);
  });
});

describe("a restored copy", () => {
  /** A copy of a shard with a few writes, restored to its end. */
  async function restoredCopy(): Promise<ShardStub> {
    const shard = await freshShard();
    for (let index = 0; index < 3; index++) {
      valueOf(
        await shard.putValue(unique("k"), "v", { kind: "any" }, autoKey()),
      );
    }
    await shard.flushLog();
    const copy = unassignedShard();
    valueOf(await copy.restoreFrom(await nameOf(shard), {}));
    return copy;
  }

  it("leaves no alarm behind when it is discarded", async () => {
    // deleteAll removes the alarm too (compatibility date 2026-02-24 on):
    // discardCopy relies on it, with no deleteAlarm of its own.
    const copy = await restoredCopy();
    await runInDurableObject(copy, (_instance: Shard, state) =>
      state.storage.setAlarm(runtimeNow() + 60_000),
    );
    valueOf(await copy.discardCopy());
    expect(
      await runInDurableObject(copy, (_instance: Shard, state) =>
        state.storage.getAlarm(),
      ),
    ).toBeNull();
    // Untouched again: it may be restored into.
    expect((await copy.backupStatus()).restoredFrom).toBeNull();
  });

  it("keeps its name through a discard, and stores none it does not know", async () => {
    // An instance started without its name (an old alarm, a stub by id)
    // files its backups under the name it kept (base.ts shardName).
    const nameless = async (
      copy: DurableObjectStub<Shard>,
    ): Promise<DurableObjectStub<Shard>> => {
      await runInDurableObject(copy, (_instance, state) => {
        state.abort("a new instance");
      }).catch(() => undefined);
      return env.SHARD.get(env.SHARD.idFromString(copy.id.toString()));
    };
    const storedName = (copy: DurableObjectStub<Shard>) =>
      runInDurableObject(copy, (_instance: Shard, state) =>
        state.storage.kv.get<string>("shard-name"),
      );
    const kept = await restoredCopy();
    const name = await nameOf(kept);
    const keptNameless = await nameless(kept);
    valueOf(await keptNameless.discardCopy());
    expect(await storedName(keptNameless)).toBe(name);
    expect((await keptNameless.backupStatus()).shard).toBe(name);
    // With no name stored, the discard stores none (not the id).
    const unknown = await restoredCopy();
    await runInDurableObject(unknown, (_instance: Shard, state) => {
      state.storage.kv.delete("shard-name");
    });
    const unknownNameless = await nameless(unknown);
    valueOf(await unknownNameless.discardCopy());
    expect(await storedName(unknownNameless)).toBeUndefined();
  });

  it("refuses a snapshot instead of waiting for a log it does not keep", async () => {
    const copy = await restoredCopy();
    const result = await copy.takeSnapshot();
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe("invalid_request");
    const response = await call(
      `/admin/shards/${await nameOf(copy)}/snapshot`,
      {
        method: "POST",
      },
    );
    expect(response.status).toBe(400);
    await response.body?.cancel();
  });

  it("stops a snapshot whose log cannot reach its end", async () => {
    const copy = await restoredCopy();
    const outcome = await runInDurableObject(copy, async (_instance, state) => {
      let reads = 0;
      const real = state.storage.sql;
      // Counts the reads of the unshipped log, and stops a run that spins.
      const sql = new Proxy(real, {
        get(target, property) {
          if (property === "exec") {
            return (query: string, ...bindings: SqlStorageValue[]) => {
              if (query.includes("FROM changelog ORDER BY lsn")) {
                reads += 1;
                if (reads > 1_000) {
                  throw new Error("spinning");
                }
              }
              return target.exec(query, ...bindings);
            };
          }
          const value: unknown = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      try {
        await writeSnapshot(env.BACKUPS, unique("copy"), sql);
        return { reads, error: "" };
      } catch (error) {
        return { reads, error: String(error) };
      }
    });
    expect(outcome.error).toContain("change log");
    expect(outcome.reads).toBeLessThan(10);
  });
});

describe("retention", () => {
  /** Every key under one shard's backup prefix. */
  async function keysOf(name: string): Promise<string[]> {
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await env.BACKUPS.list({
        prefix: `shards/${name}/`,
        ...(cursor === undefined ? {} : { cursor }),
      });
      keys.push(...page.objects.map((object) => object.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor !== undefined);
    return keys;
  }

  /** Two snapshots with writes before, between and after them. */
  async function history(shard: ShardStub) {
    await writeMixedData(shard, "r1");
    const first = valueOf(await shard.takeSnapshot());
    await writeMixedData(shard, "r2");
    await shard.flushLog();
    const second = valueOf(await shard.takeSnapshot());
    await writeMixedData(shard, "r3");
    await shard.flushLog();
    return { first, second };
  }

  it("deletes nothing while no snapshot is older than the window", async () => {
    const shard = await freshShard();
    const name = await nameOf(shard);
    const { first } = await history(shard);
    const before = await keysOf(name);
    const report = await pruneBackups(
      env.BACKUPS,
      name,
      first.endAt + BACKUP_RETENTION_MS - 1,
    );
    expect(report).toMatchObject({
      baseStartLsn: null,
      deletedSnapshots: 0,
      deletedLogSegments: 0,
    });
    expect(await keysOf(name)).toEqual(before);
  });

  it("keeps every restore point inside the window and deletes the rest", async () => {
    const shard = await freshShard();
    const name = await nameOf(shard);
    const { first, second } = await history(shard);
    const report = await pruneBackups(
      env.BACKUPS,
      name,
      second.endAt + BACKUP_RETENTION_MS,
    );
    expect(report).toMatchObject({
      baseStartLsn: second.startLsn,
      deletedSnapshots: 1,
      more: false,
    });
    expect(report.deletedLogSegments).toBeGreaterThan(0);

    const keys = await keysOf(name);
    expect(keys.some((key) => key.includes(`/snapshots/${first.id}/`))).toBe(
      false,
    );
    expect(keys.some((key) => key.includes(`/snapshots/${second.id}/`))).toBe(
      true,
    );
    // Every remaining log segment reaches past the base's start.
    for (const key of keys.filter((key) => key.includes("/log/"))) {
      const last = Number(/-(\d+)\.ndjson$/.exec(key)?.[1]);
      expect(last, key).toBeGreaterThan(second.startLsn);
    }

    // The newest state and the base itself still restore exactly...
    await expectIdentical(await rebuild(shard), shard);
    const atBase = unassignedShard();
    valueOf(await atBase.restoreFrom(name, { lsn: second.endLsn }));
    // ...and a point before the base is reported as no longer kept.
    const tooOld = await unassignedShard().restoreFrom(name, {
      lsn: first.endLsn,
    });
    expect(tooOld.ok === false && tooOld.error.code).toBe("backup_incomplete");
  });

  it("is idempotent", async () => {
    const shard = await freshShard();
    const name = await nameOf(shard);
    const { second } = await history(shard);
    const now = second.endAt + BACKUP_RETENTION_MS;
    await pruneBackups(env.BACKUPS, name, now);
    const after = await keysOf(name);
    expect(await pruneBackups(env.BACKUPS, name, now)).toMatchObject({
      deletedSnapshots: 0,
      deletedLogSegments: 0,
    });
    expect(await keysOf(name)).toEqual(after);
  });

  it("snapshots a shard that changed at all once its snapshot is a week old", async () => {
    const shard = await freshShard();
    await writeMixedData(shard, "r1");
    valueOf(await shard.takeSnapshot());
    await writeMixedData(shard, "r2");
    await runInDurableObject(shard, (_instance: Shard, state) => {
      state.storage.sql.exec(
        "UPDATE backup_state SET snapshot_at = ?",
        runtimeNow() - SNAPSHOT_MAX_AGE_MS,
      );
    });
    await runDurableObjectAlarm(shard);
    expect(await listSnapshots(env.BACKUPS, await nameOf(shard))).toHaveLength(
      2,
    );
  });
});
