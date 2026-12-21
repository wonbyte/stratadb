/**
 * Holds on absent keys (src/kv/kv.ts holdAbsent) once the slot's history
 * floor has moved: a standing hold is extended, one that would prove
 * nothing is never made, and a branch's follow its slot. And garbage
 * collection under a clock that stepped back.
 */
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { unwrap } from "../../src/core/errors";
import { createBranch, freezeBranch, writeBranch } from "../../src/kv/branches";
import {
  collectGarbage,
  commitKeys,
  holdAbsent,
  readKeys,
  readSlotMeta,
  writtenSince,
} from "../../src/kv/kv";
import type { Shard } from "../../src/shard/shard";
import {
  FIRST_DELTA_CURSOR,
  FIRST_SLOT_CURSOR,
  type SlotCursor,
  type SlotPage,
} from "../../src/shard/slot-data";
import { slotOf } from "../../src/slots/partition";
import { runtimeNow } from "../support/clock";
import {
  freshShard,
  moveSlot,
  unassignedShard,
  unique,
} from "../support/helpers";

const T = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;

type Txn = <X>(work: () => X) => X;

/** Runs `work` over a fresh shard's own storage. */
async function inShard(work: (sql: SqlStorage, txn: Txn) => void) {
  const shard = await freshShard();
  await runInDurableObject(shard, (_instance: Shard, state) => {
    work(state.storage.sql, (callback) =>
      state.storage.transactionSync(callback),
    );
  });
}

const reading = (now: number) => ({ now, waitForCommits: true });

function put(
  sql: SqlStorage,
  key: string,
  value: string | null,
  now: number,
): void {
  commitKeys(
    sql,
    {
      reads: [],
      writes: [{ key, value }],
      idempotencyKey: unique("w"),
      fingerprint: "f",
    },
    "transaction_conflict",
    now,
  );
}

/** Raises the slot's floor by collecting an old version of `other`. */
function raiseFloor(sql: SqlStorage, txn: Txn, other: string): number {
  txn(() => put(sql, other, "1", T));
  txn(() => put(sql, other, "2", T + MIN));
  txn(() => collectGarbage(sql, slotOf(other), T + 10 * MIN));
  return readSlotMeta(sql, slotOf(other)).snapshotFloor;
}

function holdOf(sql: SqlStorage, key: string) {
  return sql
    .exec<{ since: number; until: number }>(
      "SELECT since, until FROM kv_absent_holds WHERE key = ?",
      key,
    )
    .toArray();
}

describe("a hold, once the slot's floor passed its sequence", () => {
  it("is extended, and still tells a write from none", async () => {
    await inShard((sql, txn) => {
      const tag = `{${unique("ext")}}`;
      const [key, other] = [`${tag}k`, `${tag}o`];
      const slot = slotOf(key);
      txn(() => put(sql, other, "0", T));
      const { seq } = readSlotMeta(sql, slot);
      txn(() => holdAbsent(sql, slot, [key], seq, T + HOUR, T));
      expect(raiseFloor(sql, txn, other)).toBeGreaterThan(seq);

      txn(() => holdAbsent(sql, slot, [key], seq, T + 9 * HOUR, T + 11 * MIN));
      expect(holdOf(sql, key)).toEqual([{ since: seq, until: T + 9 * HOUR }]);
      expect(writtenSince(sql, key, seq, T + 5 * HOUR)).toBe(false);

      // Written and deleted since: the tombstone is kept, and tells.
      txn(() => put(sql, key, "v", T + HOUR));
      txn(() => put(sql, key, null, T + HOUR));
      txn(() => collectGarbage(sql, slot, T + 4 * HOUR));
      expect(writtenSince(sql, key, seq, T + 5 * HOUR)).toBe(true);
    });
  });

  it("is not made anew, nor from an earlier sequence, nor once it ended", async () => {
    await inShard((sql, txn) => {
      const tag = `{${unique("not")}}`;
      const [fresh, later, ended, other] = [
        `${tag}f`,
        `${tag}l`,
        `${tag}e`,
        `${tag}o`,
      ];
      const slot = slotOf(fresh);
      txn(() => put(sql, other, "0", T));
      const { seq } = readSlotMeta(sql, slot);
      txn(() => holdAbsent(sql, slot, [ended], seq, T + 5 * MIN, T));
      const floor = raiseFloor(sql, txn, other);
      expect(floor).toBeGreaterThan(seq);
      const now = T + 11 * MIN;
      txn(() => holdAbsent(sql, slot, [later], floor, T + HOUR, now));

      txn(() =>
        holdAbsent(sql, slot, [fresh, later, ended], seq, T + 9 * HOUR, now),
      );
      expect(holdOf(sql, fresh)).toEqual([]);
      expect(holdOf(sql, later)).toEqual([{ since: floor, until: T + HOUR }]);
      expect(holdOf(sql, ended)).toEqual([]);
      for (const key of [fresh, later, ended]) {
        expect(writtenSince(sql, key, seq, now)).toBe(true);
      }
    });
  });

  it("holds a frozen branch's never-written key for as long as its change set may wait", async () => {
    await inShard((sql, txn) => {
      const prefix = `{${unique("fr")}}:`;
      const [other, fresh] = [`${prefix}other`, `${prefix}fresh`];
      const id = `br_${"e".repeat(24)}`;
      txn(() => put(sql, other, "0", T));
      txn(() => createBranch(sql, { id, client: "c", prefix, ttlMs: HOUR }, T));
      txn(() =>
        writeBranch(
          sql,
          id,
          "c",
          { key: fresh, value: "n", ttlMs: null, condition: { kind: "any" } },
          "w1",
          "f1",
          reading(T),
        ),
      );
      raiseFloor(sql, txn, other);
      const frozen = txn(() =>
        freezeBranch(sql, id, "c", prefix, "p", reading(T + 21 * MIN)),
      );
      const since = frozen.entries[0]?.baseSeq ?? -1;
      expect(since).toBeGreaterThanOrEqual(0);
      expect(writtenSince(sql, fresh, since, T + 72 * HOUR)).toBe(false);
    });
  });

  it("is taken at the sequence a caller names, while it can prove it", async () => {
    const shard = await freshShard();
    const tag = `{${unique("at")}}`;
    const [key, other] = [`${tag}k`, `${tag}o`];
    const write = async (name: string, value: string) =>
      unwrap(await shard.putValue(name, value, { kind: "any" }, unique("i")));
    await write(key, "v");
    const gone = unwrap(
      await shard.deleteValue(key, { kind: "any" }, unique("i")),
    );
    const since = gone.snapshot;
    expect(since).toBeGreaterThan(0);
    await write(other, "1");
    const until = runtimeNow() + 48 * HOUR;
    unwrap(await shard.readKeysHeld([key], until, { [key]: since }));
    await write(other, "2");
    await runInDurableObject(shard, (_instance: Shard, state) => {
      const sql = state.storage.sql;
      const later = runtimeNow() + 10 * MIN;
      state.storage.transactionSync(() =>
        collectGarbage(sql, slotOf(key), later),
      );
      expect(readSlotMeta(sql, slotOf(key)).snapshotFloor).toBeGreaterThan(
        since,
      );
      expect(writtenSince(sql, key, since, later)).toBe(false);
    });
    // A name every object has is a key like any other.
    const odd = "constructor";
    const view = unwrap(await shard.readKeysHeld([odd], until));
    await runInDurableObject(shard, (_instance: Shard, state) => {
      expect(holdOf(state.storage.sql, odd)).toEqual([
        { since: view.snapshot, until },
      ]);
    });
  });
});

describe("a branch's holds in a slot transfer", () => {
  /** A branch that read `fresh` absent, on a slot whose floor moved since. */
  async function branched(prefix: string) {
    const source = await freshShard();
    const [fresh, other] = [`${prefix}fresh`, `${prefix}o`];
    const id = `br_${"f".repeat(24)}`;
    const write = async (key: string, value: string) =>
      unwrap(await source.putValue(key, value, { kind: "any" }, unique("k")));
    await write(other, "0");
    unwrap(await source.createBranch({ id, client: "c", prefix, ttlMs: HOUR }));
    unwrap(
      await source.branchWrite(
        id,
        "c",
        { key: fresh, value: "n", ttlMs: null, condition: { kind: "any" } },
        "w1",
      ),
    );
    await write(other, "1");
    await runInDurableObject(source, (_instance: Shard, state) => {
      state.storage.transactionSync(() =>
        collectGarbage(
          state.storage.sql,
          slotOf(fresh),
          runtimeNow() + 6 * MIN,
        ),
      );
    });
    const written = async (shard: DurableObjectStub<Shard>) =>
      unwrap(await shard.branchDiff(id, "c", prefix)).entries[0]?.baseWritten ??
      false;
    expect(await written(source)).toBe(false);
    return { source, fresh, written };
  }

  it("stand on the slot's new shard, and still tell a write", async () => {
    const { source, fresh, written } = await branched(`{${unique("mv")}}:`);
    const target = unassignedShard();
    await moveSlot(source, target, slotOf(fresh), 2);
    expect(await written(target)).toBe(false);

    // Written, deleted and collected as far as the hold allows.
    unwrap(await target.putValue(fresh, "x", { kind: "any" }, unique("k")));
    unwrap(await target.deleteValue(fresh, { kind: "any" }, unique("k")));
    await runInDurableObject(target, (_instance: Shard, state) => {
      state.storage.transactionSync(() =>
        collectGarbage(
          state.storage.sql,
          slotOf(fresh),
          runtimeNow() + 6 * MIN,
        ),
      );
    });
    expect(await written(target)).toBe(true);
  });

  it("are refused, not guessed, from a source that sends none", async () => {
    const { source, fresh, written } = await branched(`{${unique("old")}}:`);
    const target = unassignedShard();
    await runInDurableObject(source, (_instance: Shard, state) => {
      state.storage.sql.exec("DELETE FROM kv_absent_holds");
    });
    await moveSlot(source, target, slotOf(fresh), 2);
    expect(await written(target)).toBe(true);
  });

  it("go with a placement's carve, and leave the shard that gave it up", async () => {
    const { source, fresh, written } = await branched(
      `acme/{${unique("cv")}}:`,
    );
    const target = unassignedShard();
    const slot = slotOf(fresh);
    const [move, placed] = ["carve-1", "acme/"];
    const copy = async (
      read: (cursor: SlotCursor) => Promise<SlotPage>,
      first: SlotCursor,
      fence: number,
    ) => {
      for (let cursor: SlotCursor | null = first; cursor !== null;) {
        // semguard: -typescript/no-await-in-loop -- each page's cursor comes from the previous page
        const page: SlotPage = await read(cursor);
        // semguard: -typescript/no-await-in-loop -- pages are applied in order
        unwrap(await target.importSlotPage(slot, page, move, fence));
        cursor = page.next;
      }
    };
    unwrap(await target.beginScopedImport(slot, placed, move, 1));
    unwrap(await source.beginCarve(slot, placed, move, 1));
    await copy(
      async (cursor) =>
        unwrap(await source.exportCarvePage(slot, placed, cursor, move, 2)),
      FIRST_SLOT_CURSOR,
      2,
    );
    unwrap(await source.freezeCarve(slot, placed, move, 3));
    await copy(
      async (cursor) =>
        unwrap(await source.exportCarveDelta(slot, placed, cursor, move, 4)),
      FIRST_DELTA_CURSOR,
      4,
    );
    unwrap(await target.activateSlot(slot, 2, move, 5));
    unwrap(await source.releaseCarve(slot, placed, move, 6));
    expect(await written(target)).toBe(false);
    await runInDurableObject(source, (_instance: Shard, state) => {
      expect(holdOf(state.storage.sql, fresh)).toEqual([]);
    });
  });
});

describe("garbage collection when the clock steps back", () => {
  it("never brings a deleted or expired key's older value back", async () => {
    for (const last of ["deleted", "expired"]) {
      // semguard: -typescript/no-await-in-loop -- one shard at a time
      await inShard((sql, txn) => {
        const key = `{${unique("ck")}}k`;
        const read = (now: number) =>
          readKeys(sql, [key], null, reading(now)).items[0]?.value;
        txn(() => put(sql, key, "v1", T));
        txn(() => put(sql, key, "v2", T + 1000)); // v1 superseded at T+1000
        // The clock is half a second back.
        if (last === "deleted") {
          txn(() => put(sql, key, null, T + 500));
        } else {
          txn(() =>
            commitKeys(
              sql,
              {
                reads: [],
                writes: [{ key, value: "v3", expiresAt: T + 550 }],
                idempotencyKey: unique("w"),
                fingerprint: "f",
              },
              "transaction_conflict",
              T + 500,
            ),
          );
        }
        expect(read(T + 600)).toBeNull();
        const between = T + 5 * MIN + 700;
        txn(() => collectGarbage(sql, slotOf(key), between));
        expect(read(between), last).toBeNull();
        // Once the older version may go too, so does the last one.
        const after = T + 5 * MIN + 1100;
        txn(() => collectGarbage(sql, slotOf(key), after));
        expect(read(after)).toBeNull();
        expect(
          sql.exec("SELECT 1 FROM kv_versions WHERE key = ?", key).toArray(),
        ).toEqual([]);
      });
    }
  });
});
