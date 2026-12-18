import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { type ErrorCode, type Result, unwrap } from "../../src/core/errors";
import { slotOf } from "../../src/slots/partition";
import type { Shard } from "../../src/shard/shard";
import {
  EXPORT_PAGE_ROWS,
  FIRST_SLOT_CURSOR,
  type SlotCursor,
  type SlotPage,
} from "../../src/shard/slot-data";
import type { RowChange } from "../../src/shard/slot-moves";
import {
  ALL_SLOTS,
  copySlot,
  del,
  freshShard,
  get,
  keysInSlot,
  moveSlot,
  present,
  put,
  TEST_MOVE,
  unassignedShard,
} from "../support/helpers";

type ShardStub = DurableObjectStub<Shard>;

function codeOf(result: Result<unknown>): ErrorCode | "ok" {
  return result.ok ? "ok" : result.error.code;
}

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}`);
  }
  return result.value;
}

/** Counts the rows a shard physically holds for a slot, in all tables. */
function rowsHeld(shard: ShardStub, slot: number): Promise<number> {
  return runInDurableObject(shard, (_instance: Shard, state) => {
    const count = (table: string): number =>
      state.storage.sql
        .exec<{
          n: number;
        }>(`SELECT COUNT(*) AS n FROM ${table} WHERE slot = ?`, slot)
        .one().n;
    return (
      count("kv_versions") +
      count("accounts") +
      count("entries") +
      count("holds") +
      count("lost_legs")
    );
  });
}

const SLOT = slotOf("probe");

describe("ownership check", () => {
  it("rejects every data operation on a shard that owns nothing", async () => {
    const shard = unassignedShard();
    const transfer = {
      transferId: "t1",
      fromAccount: "alice",
      toAccount: "bob",
      amount: 1,
    };
    const results = [
      await get(shard, "k"),
      await put(shard, "k", "v"),
      await del(shard, "k"),
      await shard.createAccount("alice", "user"),
      await shard.getAccount("alice"),
      await shard.listEntries("alice", 0, 10),
      await shard.transfer(transfer, "test-request"),
    ];
    expect(results.map(codeOf)).toEqual(
      new Array(results.length).fill("stale_map"),
    );
  });

  it("serves only the slots it was assigned", async () => {
    const shard = unassignedShard();
    await shard.assignSlots([SLOT], 1);
    expect(codeOf(await put(shard, "probe", "v"))).toBe("ok");
    const [elsewhere] = keysInSlot((SLOT + 1) % 256, 1) as [string];
    expect(codeOf(await put(shard, elsewhere, "v"))).toBe("stale_map");
  });

  it("rejects a transfer when only one account's slot is owned", async () => {
    const shard = unassignedShard();
    await shard.assignSlots([slotOf("alice")], 1);
    expect(slotOf("bob")).not.toBe(slotOf("alice"));
    valueOf(await shard.createAccount("alice", "system"));
    const result = await shard.transfer(
      { transferId: "t1", fromAccount: "alice", toAccount: "bob", amount: 1 },
      "test-request",
    );
    expect(codeOf(result)).toBe("stale_map");
    expect(valueOf(await shard.getAccount("alice")).balance).toBe(0);
  });

  it("validates before it checks ownership", async () => {
    const shard = unassignedShard();
    expect(codeOf(await get(shard, ""))).toBe("invalid_request");
  });

  it("records ownership durably, across eviction", async () => {
    const shard = unassignedShard();
    await shard.assignSlots([SLOT], 7);
    await evictDurableObject(shard);
    expect(await shard.listSlots()).toEqual([
      { slot: SLOT, state: "owned", mapVersion: 7 },
    ]);
    expect(codeOf(await put(shard, "probe", "v"))).toBe("ok");
  });
});

describe("assignSlots", () => {
  it("is idempotent and keeps the first version", async () => {
    const shard = unassignedShard();
    await shard.assignSlots([1, 2], 1);
    await shard.assignSlots([1, 2, 3], 5);
    expect(await shard.listSlots()).toEqual([
      { slot: 1, state: "owned", mapVersion: 1 },
      { slot: 2, state: "owned", mapVersion: 1 },
      { slot: 3, state: "owned", mapVersion: 5 },
    ]);
  });

  it("cannot resurrect a slot that was moved away", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    await moveSlot(source, target, SLOT, 2);
    // A late, duplicated bootstrap message must change nothing.
    await source.assignSlots(ALL_SLOTS, 1);
    expect(codeOf(await put(source, "probe", "v"))).toBe("stale_map");
  });
});

describe("slot move protocol", () => {
  it("moves key-value data exactly, across several pages", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    const keys = keysInSlot(SLOT, EXPORT_PAGE_ROWS * 2 + 30);
    for (const key of keys) {
      valueOf(await put(source, key, `value of ${key}`));
    }

    const pages = await moveSlot(source, target, SLOT, 2);

    // The live copy: 2 full pages and a partial one of key versions, then
    // the same again for the idempotency records of those writes. Then the
    // frozen copy: nothing changed meanwhile, so one page with no rows.
    expect(pages.map((page) => page.kv.length)).toEqual([
      EXPORT_PAGE_ROWS,
      EXPORT_PAGE_ROWS,
      30,
      0,
      0,
      0,
      0,
    ]);
    expect(pages.map((page) => page.commits.length)).toEqual([
      0,
      0,
      0,
      EXPORT_PAGE_ROWS,
      EXPORT_PAGE_ROWS,
      30,
      0,
    ]);
    expect(pages.at(-1)?.changes).toEqual([]);
    // The first page carries the slot's sequence state: one commit per key.
    expect(pages[0]?.meta).toEqual({ seq: keys.length, snapshotFloor: 0 });
    for (const key of keys) {
      expect(await get(target, key)).toEqual({
        ok: true,
        value: `value of ${key}`,
      });
    }
    expect(await rowsHeld(target, SLOT)).toBe(keys.length);
    expect(await rowsHeld(source, SLOT)).toBe(0);
  });

  it("cuts pages by size when values are large", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    const keys = keysInSlot(SLOT, 30, "big");
    // 30 values of 60,000 characters are 1.8 MB: several pages of at most
    // about half a megabyte each.
    const value = "x".repeat(60_000);
    for (const key of keys) {
      valueOf(await put(source, key, value));
    }
    const pages = await moveSlot(source, target, SLOT, 2);
    const kvPages = pages.filter((page) => page.kv.length > 0);
    expect(kvPages.length).toBeGreaterThan(2);
    for (const page of kvPages) {
      expect(page.kv.length).toBeLessThan(12);
    }
    for (const key of keys) {
      expect(valueOf(await get(target, key))).toBe(value);
    }
  });

  it("moves accounts with balances, versions and full history", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    const [alice, bob] = keysInSlot(SLOT, 2, "acct") as [string, string];
    valueOf(await source.createAccount("bank", "system"));
    valueOf(await source.createAccount(alice, "user"));
    valueOf(await source.createAccount(bob, "user"));
    const pay = (id: string, from: string, to: string, amount: number) =>
      source.transfer(
        { transferId: id, fromAccount: from, toAccount: to, amount },
        "test-request",
      );
    valueOf(await pay("fund", "bank", alice, 1_000));
    valueOf(await pay("p1", alice, bob, 300));
    valueOf(await pay("p2", bob, alice, 50));
    const before = {
      alice: valueOf(await source.getAccount(alice)),
      bob: valueOf(await source.getAccount(bob)),
      aliceEntries: valueOf(await source.listEntries(alice, 0, 50)),
    };

    await moveSlot(source, target, SLOT, 2);

    expect(valueOf(await target.getAccount(alice))).toEqual(before.alice);
    expect(valueOf(await target.getAccount(bob))).toEqual(before.bob);
    expect(valueOf(await target.listEntries(alice, 0, 50))).toEqual(
      before.aliceEntries,
    );
    // Each shard is internally consistent, and together they hold all the
    // money: the bank stayed behind with -1000, the users took +1000 along.
    const [sourceAudit, targetAudit] = [
      await source.auditLedger(),
      await target.auditLedger(),
    ];
    expect(sourceAudit.consistent && targetAudit.consistent).toBe(true);
    expect(sourceAudit.balanceSum).toBe(-1_000);
    expect(targetAudit.balanceSum).toBe(1_000);
  });

  it("carries idempotency records along, so a retry after the move replays", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    const [alice, bob] = keysInSlot(SLOT, 2, "acct") as [string, string];
    valueOf(await source.createAccount(alice, "system"));
    valueOf(await source.createAccount(bob, "user"));
    const request = {
      transferId: "pay-1",
      fromAccount: alice,
      toAccount: bob,
      amount: 70,
    };
    expect(valueOf(await source.transfer(request, "r1")).replayed).toBe(false);

    await moveSlot(source, target, SLOT, 2);

    // The client never saw the first response and retries; the request now
    // reaches the new owner, which must recognise it.
    expect(valueOf(await target.transfer(request, "r2")).replayed).toBe(true);
    expect(valueOf(await target.getAccount(bob)).balance).toBe(70);
    expect(
      codeOf(await target.transfer({ ...request, amount: 71 }, "r3")),
    ).toBe("idempotency_conflict");
  });

  it("moves prepared holds, so a transfer in flight can finish on the target", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    const [alice] = keysInSlot(SLOT, 1, "acct") as [string];
    valueOf(await source.createAccount("bank", "system"));
    valueOf(await source.createAccount(alice, "user"));
    valueOf(
      await source.transfer(
        {
          transferId: "fund",
          fromAccount: "bank",
          toAccount: alice,
          amount: 100,
        },
        "test-request",
      ),
    );
    // Alice's leg of a cross-shard transfer is prepared, then her slot moves.
    const leg = {
      transferId: "x1",
      accountId: alice,
      counterparty: "someone-else",
      amount: -60,
      attempt: 1,
    };
    expect(valueOf(await source.prepareTransfer(leg, "r1"))).toBe("prepared");

    await moveSlot(source, target, SLOT, 2);

    expect((await target.auditLedger()).pendingHolds).toBe(1);
    expect((await source.auditLedger()).pendingHolds).toBe(0);
    // The promise still binds on the new owner: only 40 is spendable.
    expect(
      codeOf(
        await target.prepareTransfer(
          { ...leg, transferId: "x2", amount: -41 },
          "r2",
        ),
      ),
    ).toBe("insufficient_funds");
    // And the decision can be delivered there.
    valueOf(await target.commitTransfer(leg, "r3"));
    expect(valueOf(await target.getAccount(alice)).balance).toBe(40);
    expect((await target.auditLedger()).pendingHolds).toBe(0);
  });

  it("moves the tombstones of lost legs, so a late prepare stays refused", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    const [alice] = keysInSlot(SLOT, 1, "acct") as [string];
    valueOf(await source.createAccount(alice, "user"));
    const leg = {
      transferId: "lost-1",
      accountId: alice,
      counterparty: "someone-else",
      amount: 10,
      attempt: 3,
    };
    // The commit finds the leg neither held nor applied (a restored copy
    // lost it): it leaves a tombstone.
    expect(codeOf(await source.commitTransfer(leg, "r1"))).toBe(
      "transfer_not_prepared",
    );
    expect(codeOf(await source.prepareTransfer(leg, "r2"))).toBe(
      "transfer_in_progress",
    );

    await moveSlot(source, target, SLOT, 2);

    expect(await rowsHeld(source, SLOT)).toBe(0);
    for (const attempt of [2, 3]) {
      expect(
        codeOf(await target.prepareTransfer({ ...leg, attempt }, "r3")),
      ).toBe("transfer_in_progress");
    }
    expect((await target.auditLedger()).pendingHolds).toBe(0);
    // A later attempt is not refused.
    expect(
      valueOf(await target.prepareTransfer({ ...leg, attempt: 4 }, "r4")),
    ).toBe("prepared");
  });

  it("is frozen on the source and closed on the target during the copy", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    valueOf(await put(source, "probe", "before"));

    valueOf(await source.beginSlotExport(SLOT, TEST_MOVE));
    valueOf(await target.beginSlotImport(SLOT, TEST_MOVE));
    await copySlot(source, target, SLOT);

    for (const shard of [source, target]) {
      expect(codeOf(await get(shard, "probe"))).toBe("slot_migrating");
      expect(codeOf(await put(shard, "probe", "x"))).toBe("slot_migrating");
      expect(codeOf(await del(shard, "probe"))).toBe("slot_migrating");
    }
    // Other slots of the source are unaffected.
    const [other] = keysInSlot((SLOT + 1) % 256, 1) as [string];
    expect(codeOf(await put(source, other, "v"))).toBe("ok");

    valueOf(await target.activateSlot(SLOT, 2, TEST_MOVE));
    // Target serves; source is still frozen until it is released.
    expect(valueOf(await get(target, "probe"))).toBe("before");
    expect(codeOf(await get(source, "probe"))).toBe("slot_migrating");

    valueOf(await source.releaseSlot(SLOT, 2, TEST_MOVE));
    expect(codeOf(await get(source, "probe"))).toBe("stale_map");
  });

  it("never has the slot writable on both shards, at any step", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    valueOf(await put(source, "probe", "v0"));

    /** Tries a write on both shards and returns how many accepted it. */
    const acceptedWrites = async (value: string): Promise<number> => {
      const results = [
        await put(source, "probe", value),
        await put(target, "probe", value),
      ];
      return results.filter((result) => result.ok).length;
    };

    const steps: (() => Promise<unknown>)[] = [
      () => source.beginSlotExport(SLOT, TEST_MOVE),
      () => target.beginSlotImport(SLOT, TEST_MOVE),
      () => copySlot(source, target, SLOT),
      () => target.activateSlot(SLOT, 2, TEST_MOVE),
      () => source.releaseSlot(SLOT, 2, TEST_MOVE),
    ];
    const accepted = [await acceptedWrites("w0")];
    for (const [index, step] of steps.entries()) {
      await step();
      // Evict both: the guarantee must come from SQLite, not from memory.
      await evictDurableObject(source);
      await evictDurableObject(target);
      accepted.push(await acceptedWrites(`w${index + 1}`));
    }
    // Writable on the source, then on neither, then on the target only.
    expect(accepted).toEqual([1, 0, 0, 0, 1, 1]);
    expect(valueOf(await get(target, "probe"))).toBe("w5");
  });

  it("keeps the frozen state across eviction", async () => {
    const source = await freshShard();
    valueOf(await source.beginSlotExport(SLOT, TEST_MOVE));
    await evictDurableObject(source);
    expect(codeOf(await put(source, "probe", "v"))).toBe("slot_migrating");
  });

  it("can repeat every step without changing the outcome", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    const keys = keysInSlot(SLOT, 5);
    for (const key of keys) {
      valueOf(await put(source, key, key));
    }
    for (let repeat = 0; repeat < 2; repeat++) {
      valueOf(await source.beginSlotExport(SLOT, TEST_MOVE));
    }
    for (let repeat = 0; repeat < 2; repeat++) {
      valueOf(await target.beginSlotImport(SLOT, TEST_MOVE));
      // The whole copy runs twice, and the second beginSlotImport runs
      // after the first copy: it must not throw the copied rows away.
      await copySlot(source, target, SLOT);
    }
    expect(await rowsHeld(target, SLOT)).toBe(keys.length);
    for (let repeat = 0; repeat < 2; repeat++) {
      valueOf(await target.activateSlot(SLOT, 2, TEST_MOVE));
      valueOf(await source.releaseSlot(SLOT, 2, TEST_MOVE));
    }
    for (const key of keys) {
      expect(valueOf(await get(target, key))).toBe(key);
    }
    // The second activate did not change the recorded version.
    expect(
      (await target.listSlots()).find((record) => record.slot === SLOT),
    ).toEqual({ slot: SLOT, state: "owned", mapVersion: 2 });
  });

  it("clears leftovers when a slot comes back to a former owner", async () => {
    const first = await freshShard();
    const second = unassignedShard();
    valueOf(await put(first, "probe", "one"));
    await moveSlot(first, second, SLOT, 2);
    valueOf(await put(second, "probe", "two"));
    await moveSlot(second, first, SLOT, 3);
    expect(valueOf(await get(first, "probe"))).toBe("two");
    expect(await rowsHeld(second, SLOT)).toBe(0);
  });

  it("rejects transitions that do not fit the slot's state", async () => {
    const owner = await freshShard();
    const stranger = unassignedShard();
    const conflicts = [
      // Not frozen: its data may still change, so it must not be read out.
      await owner.exportSlotPage(SLOT, FIRST_SLOT_CURSOR, TEST_MOVE),
      await owner.importSlotPage(
        SLOT,
        {
          kv: [],
          accounts: [],
          entries: [],
          holds: [],
          commits: [],
          meta: null,
          next: null,
        },
        TEST_MOVE,
      ),
      // An owner must not start importing over live data.
      await owner.beginSlotImport(SLOT, TEST_MOVE),
      // Releasing without having frozen first would drop live data.
      await owner.releaseSlot(SLOT, 2, TEST_MOVE),
      await stranger.beginSlotExport(SLOT, TEST_MOVE),
      await stranger.activateSlot(SLOT, 2, TEST_MOVE),
      await stranger.releaseSlot(SLOT, 2, TEST_MOVE),
    ];
    expect(conflicts.map(codeOf)).toEqual(
      new Array(conflicts.length).fill("slot_state_conflict"),
    );
    // Nothing was disturbed.
    expect(codeOf(await put(owner, "probe", "v"))).toBe("ok");
  });
});

/** Every row a shard holds for a slot, per table, in primary-key order. */
function slotRows(
  shard: ShardStub,
  slot: number,
): Promise<Record<string, unknown[][]>> {
  return runInDurableObject(shard, (_instance: Shard, state) => {
    const tables: Record<string, string> = {
      kv_versions: "key, seq",
      kv_slots: "slot",
      kv_commits: "idempotency_key",
      accounts: "account_id",
      entries: "account_id, version",
      holds: "account_id, transfer_id",
      lost_legs: "account_id, transfer_id",
    };
    return Object.fromEntries(
      Object.entries(tables).map(([table, order]) => [
        table,
        [
          ...state.storage.sql
            .exec(
              `SELECT * FROM ${table} WHERE slot = ? ORDER BY ${order}`,
              slot,
            )
            .raw(),
        ],
      ]),
    );
  });
}

describe("copying while serving", () => {
  it("keeps serving the slot during the live copy", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    valueOf(await put(source, "probe", "before"));
    valueOf(await target.beginSlotImport(SLOT, TEST_MOVE));
    valueOf(await source.beginSlotTracking(SLOT, TEST_MOVE));
    await copySlot(source, target, SLOT);
    expect(codeOf(await put(source, "probe", "during"))).toBe("ok");
    expect(valueOf(await get(source, "probe"))).toBe("during");
    // The target does not serve until it is activated.
    expect(codeOf(await get(target, "probe"))).toBe("slot_migrating");
  });

  it("ends with the target holding exactly the frozen source", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    const keys = keysInSlot(SLOT, EXPORT_PAGE_ROWS + 20, "k");
    for (const key of keys) {
      valueOf(await put(source, key, `v0 ${key}`));
    }
    const [alice, bob] = keysInSlot(SLOT, 2, "acct") as [string, string];
    valueOf(await source.createAccount("bank", "system"));
    valueOf(await source.createAccount(alice, "user"));
    valueOf(
      await source.transfer(
        {
          transferId: "fund",
          fromAccount: "bank",
          toAccount: alice,
          amount: 500,
        },
        "r0",
      ),
    );
    expect(
      codeOf(
        await source.commitTransfer(
          {
            transferId: "lost-early",
            accountId: alice,
            counterparty: "elsewhere",
            amount: 5,
            attempt: 1,
          },
          "r0",
        ),
      ),
    ).toBe("transfer_not_prepared");

    let frozen: Record<string, unknown[][]> = {};
    await moveSlot(source, target, SLOT, 2, async () => {
      // Changes of every kind after the live copy read the rows: updates,
      // new rows, tombstones, a new account with history, and rows that
      // disappear outright.
      for (const key of keys.slice(0, 50)) {
        valueOf(await put(source, key, `v1 ${key}`));
      }
      valueOf(await put(source, "probe", "new"));
      valueOf(await del(source, keys[60] as string));
      valueOf(await source.createAccount(bob, "user"));
      valueOf(
        await source.transfer(
          { transferId: "p1", fromAccount: alice, toAccount: bob, amount: 70 },
          "r1",
        ),
      );
      // A lost leg's tombstone, written after the live copy.
      expect(
        codeOf(
          await source.commitTransfer(
            {
              transferId: "lost-late",
              accountId: bob,
              counterparty: "elsewhere",
              amount: 5,
              attempt: 1,
            },
            "r2",
          ),
        ),
      ).toBe("transfer_not_prepared");
      await runInDurableObject(source, (_instance: Shard, state) => {
        state.storage.sql.exec(
          "DELETE FROM kv_versions WHERE key = ? AND slot = ?",
          keys[70],
          SLOT,
        );
      });
      frozen = await slotRows(source, SLOT);
    });

    expect(await slotRows(target, SLOT)).toEqual(frozen);
    expect(valueOf(await get(target, keys[0] as string))).toBe(`v1 ${keys[0]}`);
    expect(valueOf(await get(target, "probe"))).toBe("new");
    expect(valueOf(await target.getAccount(bob)).balance).toBe(70);
    // The release forgot the change set along with the data.
    await runInDurableObject(source, (_instance: Shard, state) => {
      expect(
        state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM slot_dirty")
          .one().n,
      ).toBe(0);
    });
  });

  it("takes changed rows from a source of an older version, with fewer columns", async () => {
    const target = unassignedShard();
    valueOf(await target.beginSlotImport(SLOT, TEST_MOVE));
    const [alice] = keysInSlot(SLOT, 1, "acct") as [string];
    const page = (changes: RowChange[]) => ({
      kv: [],
      accounts: [],
      entries: [],
      holds: [],
      commits: [],
      meta: null,
      next: null,
      changes,
    });
    // A hold as code from before adopted_from (shard migration 20) sends
    // it during a deploy: seven values. The column gets its default.
    valueOf(
      await target.importSlotPage(
        SLOT,
        page([
          {
            table: "holds",
            op: "put",
            row: [alice, "x1", SLOT, "elsewhere", -5, 123, 2],
          },
        ]),
        TEST_MOVE,
      ),
    );
    const rows = await runInDurableObject(target, (_instance: Shard, state) =>
      state.storage.sql
        .exec(
          "SELECT attempt, adopted_from FROM holds WHERE account_id = ?",
          alice,
        )
        .toArray(),
    );
    expect(rows).toEqual([{ attempt: 2, adopted_from: null }]);
    // A row the target already holds in full (copied before the source
    // was rolled back to older code) keeps its trailing values when a
    // short image of it changes the others.
    valueOf(
      await target.importSlotPage(
        SLOT,
        page([
          {
            table: "holds",
            op: "put",
            row: [alice, "x3", SLOT, "elsewhere", -5, 123, 4, 3],
          },
        ]),
        TEST_MOVE,
      ),
    );
    valueOf(
      await target.importSlotPage(
        SLOT,
        page([
          {
            table: "holds",
            op: "put",
            row: [alice, "x3", SLOT, "elsewhere", -5, 456, 4],
          },
        ]),
        TEST_MOVE,
      ),
    );
    const held = await runInDurableObject(target, (_instance: Shard, state) =>
      state.storage.sql
        .exec(
          "SELECT check_at, attempt, adopted_from FROM holds WHERE account_id = ? AND transfer_id = 'x3'",
          alice,
        )
        .toArray(),
    );
    expect(held).toEqual([{ check_at: 456, attempt: 4, adopted_from: 3 }]);
    // The source, on older code, drops the hold and makes a new one under
    // the same key, of another attempt: it has no adopted_from, and the
    // target's must not stay from the row it replaced.
    valueOf(
      await target.importSlotPage(
        SLOT,
        page([
          {
            table: "holds",
            op: "put",
            row: [alice, "x3", SLOT, "elsewhere", -5, 789, 5],
          },
        ]),
        TEST_MOVE,
      ),
    );
    const remade = await runInDurableObject(target, (_instance: Shard, state) =>
      state.storage.sql
        .exec(
          "SELECT check_at, attempt, adopted_from FROM holds WHERE account_id = ? AND transfer_id = 'x3'",
          alice,
        )
        .toArray(),
    );
    expect(remade).toEqual([{ check_at: 789, attempt: 5, adopted_from: null }]);
    // The same for a commit record made again under its idempotency key
    // by a new commit (another sequence number): its peers are not the
    // old record's.
    const commitOf = (seq: number, peers?: string) => ({
      table: "kv_commits",
      op: "put" as const,
      row: [
        SLOT,
        "c1",
        "fp",
        seq,
        99,
        0,
        ...(peers === undefined ? [] : [peers]),
      ],
    });
    for (const change of [commitOf(7, "[1,2]"), commitOf(7), commitOf(8)]) {
      valueOf(await target.importSlotPage(SLOT, page([change]), TEST_MOVE));
      const [record] = await runInDurableObject(
        target,
        (_instance: Shard, state) =>
          state.storage.sql
            .exec<{ seq: number; peers: string | null }>(
              "SELECT seq, peers FROM kv_commits WHERE slot = ? AND idempotency_key = 'c1'",
              SLOT,
            )
            .toArray(),
      );
      expect(record).toEqual({
        seq: change.row[3],
        peers: change.row[3] === 7 ? "[1,2]" : null,
      });
    }
    // More values than this code knows (newer code), or too few to name
    // the row and its slot, are refused.
    for (const row of [
      [alice, "x2", SLOT, "elsewhere", -5, 123, 2, null, null, 0],
      [alice, "x2"],
    ]) {
      expect(
        codeOf(
          await target.importSlotPage(
            SLOT,
            page([{ table: "holds", op: "put", row }]),
            TEST_MOVE,
          ),
        ),
      ).toBe("invalid_request");
    }
  });

  it("sends only what changed while the slot is frozen", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    for (const key of keysInSlot(SLOT, 300, "k")) {
      valueOf(await put(source, key, "v"));
    }
    const pages = await moveSlot(source, target, SLOT, 2, async () => {
      valueOf(await put(source, "probe", "late"));
    });
    const frozenPages = pages.filter((page) => page.changes !== undefined);
    expect(frozenPages).toHaveLength(1);
    // The new version and its idempotency record.
    expect(
      frozenPages[0]?.changes?.map((change) => change.table).sort(),
    ).toEqual(["kv_commits", "kv_versions"]);
    expect(valueOf(await get(target, "probe"))).toBe("late");
  });
});

describe("move ids", () => {
  const OTHER = "other-move";

  it("refuses calls that belong to another move of the slot", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    valueOf(await target.beginSlotImport(SLOT, TEST_MOVE));
    valueOf(await source.beginSlotTracking(SLOT, TEST_MOVE));
    const refused = [
      await source.beginSlotTracking(SLOT, OTHER),
      await source.exportSlotPage(SLOT, FIRST_SLOT_CURSOR, OTHER),
      await target.beginSlotImport(SLOT, OTHER),
      await target.importSlotPage(
        SLOT,
        {
          kv: [],
          accounts: [],
          entries: [],
          holds: [],
          commits: [],
          meta: null,
          next: null,
        },
        OTHER,
      ),
      await source.beginSlotExport(SLOT, OTHER),
    ];
    expect(refused.map(codeOf)).toEqual(
      new Array(refused.length).fill("slot_state_conflict"),
    );
    // The right move carries on unaffected.
    await copySlot(source, target, SLOT);
    valueOf(await source.beginSlotExport(SLOT, TEST_MOVE));
    expect(
      codeOf(await source.exportSlotDelta(SLOT, FIRST_SLOT_CURSOR, OTHER)),
    ).toBe("slot_state_conflict");
    expect(codeOf(await target.activateSlot(SLOT, 2, OTHER))).toBe(
      "slot_state_conflict",
    );
    valueOf(await target.activateSlot(SLOT, 2, TEST_MOVE));
    expect(codeOf(await source.releaseSlot(SLOT, 2, OTHER))).toBe(
      "slot_state_conflict",
    );
    valueOf(await source.releaseSlot(SLOT, 2, TEST_MOVE));
  });

  it("refuses a late call from an earlier move once the slot has moved on", async () => {
    const first = await freshShard();
    const second = unassignedShard();
    valueOf(await put(first, "probe", "one"));
    await moveSlot(first, second, SLOT, 2);
    await moveSlot(second, first, SLOT, 3);
    // A retry of the first move's release, delivered very late.
    expect(
      codeOf(await second.releaseSlot(SLOT, 2, "move-" + SLOT + "-2")),
    ).toBe("slot_state_conflict");
    expect(valueOf(await get(first, "probe"))).toBe("one");
  });

  it("keeps the changes recorded so far when tracking is started again", async () => {
    const source = await freshShard();
    valueOf(await source.beginSlotTracking(SLOT, TEST_MOVE));
    valueOf(await put(source, "probe", "v"));
    valueOf(await source.beginSlotTracking(SLOT, TEST_MOVE));
    valueOf(await source.beginSlotExport(SLOT, TEST_MOVE));
    const page = valueOf(
      await source.exportSlotDelta(
        SLOT,
        { phase: "delta", key: "", version: 0 },
        TEST_MOVE,
      ),
    );
    expect(page.changes?.length).toBe(2);
  });
});

describe("fences", () => {
  const EMPTY_PAGE = {
    kv: [],
    accounts: [],
    entries: [],
    holds: [],
    commits: [],
    meta: null,
    next: null,
  };

  it("refuses a call older than the newest the slot accepted", async () => {
    const target = unassignedShard();
    valueOf(await target.beginSlotImport(SLOT, TEST_MOVE, 5));
    valueOf(await target.importSlotPage(SLOT, EMPTY_PAGE, TEST_MOVE, 7));
    expect(
      codeOf(await target.importSlotPage(SLOT, EMPTY_PAGE, TEST_MOVE, 6)),
    ).toBe("slot_state_conflict");
    expect(codeOf(await target.beginSlotImport(SLOT, TEST_MOVE, 5))).toBe(
      "slot_state_conflict",
    );
    // A refused call records nothing: 7 is still accepted.
    valueOf(await target.importSlotPage(SLOT, EMPTY_PAGE, TEST_MOVE, 7));
  });

  it("replaces an open import of an older move, and keeps a newer one", async () => {
    const target = unassignedShard();
    valueOf(await target.beginSlotImport(SLOT, "old-move", 3));
    expect(codeOf(await target.beginSlotImport(SLOT, "older-move", 2))).toBe(
      "slot_state_conflict",
    );
    valueOf(await target.beginSlotImport(SLOT, "new-move", 9));
    expect(
      codeOf(await target.importSlotPage(SLOT, EMPTY_PAGE, "old-move", 9)),
    ).toBe("slot_state_conflict");
    valueOf(await target.importSlotPage(SLOT, EMPTY_PAGE, "new-move", 10));
  });

  it("leaves an aborted move's tombstone where nothing had arrived", async () => {
    const target = unassignedShard();
    valueOf(await target.abortSlotImport(SLOT, TEST_MOVE, 8));
    expect(codeOf(await target.beginSlotImport(SLOT, TEST_MOVE, 7))).toBe(
      "slot_state_conflict",
    );
    expect(
      (await target.listSlots()).find((record) => record.slot === SLOT),
    ).toBeUndefined();
    // A later move may still come.
    valueOf(await target.beginSlotImport(SLOT, "next-move", 9));
  });

  it("orders a call without a fence before every fenced one", async () => {
    const source = await freshShard();
    valueOf(await source.beginSlotTracking(SLOT, TEST_MOVE, 4));
    valueOf(await source.abortSlotExport(SLOT, TEST_MOVE, 6));
    // From a Directory older than fences: refused once fences arrived.
    expect(codeOf(await source.beginSlotExport(SLOT, TEST_MOVE))).toBe(
      "slot_state_conflict",
    );
    // A record from before fences (shard migration 18) takes it, as
    // before, until the first fenced call.
    await runInDurableObject(source, (_instance: Shard, state) => {
      state.storage.sql.exec("UPDATE slot_moves SET fence = 0");
    });
    valueOf(await source.beginSlotTracking(SLOT, TEST_MOVE));
    valueOf(await source.abortSlotExport(SLOT, TEST_MOVE, 1));
    expect(codeOf(await source.beginSlotExport(SLOT, TEST_MOVE))).toBe(
      "slot_state_conflict",
    );
    expect(codeOf(await put(source, "probe", "v"))).toBe("ok");
  });
});

describe("paging holds", () => {
  it("ends a page where an account ends, unless one account fills it", async () => {
    const source = await freshShard();
    const sorted = keysInSlot(SLOT, 3, "acct").toSorted((x, y) =>
      x < y ? -1 : x > y ? 1 : 0,
    );
    const a = present(sorted[0], "a first account");
    const b = present(sorted[1], "a second account");
    const c = present(sorted[2], "a third account");
    // a and b do not fit one page together; c alone does not fit one.
    const counts = new Map([
      [a, EXPORT_PAGE_ROWS - 5],
      [b, 10],
      [c, EXPORT_PAGE_ROWS + 5],
    ]);
    await runInDurableObject(source, (_instance: Shard, state) => {
      for (const [account, count] of counts) {
        state.storage.sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
           INSERT INTO holds (account_id, transfer_id, slot, counterparty,
                              amount, check_at)
           SELECT ?, printf('t%06d', i), ?, 'elsewhere', -1, 0 FROM n`,
          count,
          account,
          SLOT,
        );
      }
    });
    unwrap(await source.beginSlotTracking(SLOT, TEST_MOVE));
    const pages = [];
    let cursor: SlotCursor | null = { phase: "holds", key: "", version: 0 };
    while (cursor !== null && cursor.phase === "holds") {
      const page: SlotPage = unwrap(
        await source.exportSlotPage(SLOT, cursor, TEST_MOVE),
      );
      pages.push(page);
      cursor = page.next;
    }
    // Every hold once.
    const sent = pages.flatMap((page) =>
      page.holds.map((hold) => `${hold.accountId}/${hold.transferId}`),
    );
    expect(new Set(sent).size).toBe(sent.length);
    expect(sent.length).toBe(2 * EXPORT_PAGE_ROWS + 10);
    // a and b each travel in one page, and a cursor that older code would
    // misread (one inside an account) only follows a page of c alone.
    for (const account of [a, b]) {
      expect(
        pages.filter((page) =>
          page.holds.some((hold) => hold.accountId === account),
        ),
      ).toHaveLength(1);
    }
    for (const page of pages) {
      if (page.next?.pk !== undefined) {
        expect(new Set(page.holds.map((hold) => hold.accountId))).toEqual(
          new Set([c]),
        );
      }
    }
  });
});
