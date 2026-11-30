import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ErrorCode, Result } from "../src/errors";
import { slotOf } from "../src/partition";
import type { Shard } from "../src/shard";
import {
  EXPORT_PAGE_ROWS,
  FIRST_SLOT_CURSOR,
  type SlotCursor,
  type SlotPage,
} from "../src/slot-data";
import { ALL_SLOTS, freshShard, unassignedShard } from "./helpers";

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

/** Returns `count` distinct keys that all hash to `slot`. */
function keysInSlot(slot: number, count: number, prefix = "key"): string[] {
  const keys: string[] = [];
  for (let index = 0; keys.length < count; index++) {
    const key = `${prefix}-${index}`;
    if (slotOf(key) === slot) {
      keys.push(key);
    }
  }
  return keys;
}

/** Copies every page of `slot` from `source` to `target`; returns the pages. */
async function copySlot(
  source: ShardStub,
  target: ShardStub,
  slot: number,
): Promise<SlotPage[]> {
  const pages: SlotPage[] = [];
  let cursor: SlotCursor | null = FIRST_SLOT_CURSOR;
  while (cursor !== null) {
    const page: SlotPage = valueOf(await source.exportSlotPage(slot, cursor));
    valueOf(await target.importSlotPage(slot, page));
    pages.push(page);
    cursor = page.next;
  }
  return pages;
}

/** Runs the whole move protocol for one slot, as the Directory would. */
async function moveSlot(
  source: ShardStub,
  target: ShardStub,
  slot: number,
  version: number,
): Promise<SlotPage[]> {
  valueOf(await source.beginSlotExport(slot));
  valueOf(await target.beginSlotImport(slot));
  const pages = await copySlot(source, target, slot);
  valueOf(await target.activateSlot(slot, version));
  valueOf(await source.releaseSlot(slot, version));
  return pages;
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
    return count("kv") + count("accounts") + count("entries") + count("holds");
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
      await shard.getValue("k"),
      await shard.putValue("k", "v"),
      await shard.deleteValue("k"),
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
    expect(codeOf(await shard.putValue("probe", "v"))).toBe("ok");
    const [elsewhere] = keysInSlot((SLOT + 1) % 256, 1) as [string];
    expect(codeOf(await shard.putValue(elsewhere, "v"))).toBe("stale_map");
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
    expect(codeOf(await shard.getValue(""))).toBe("invalid_request");
  });

  it("records ownership durably, across eviction", async () => {
    const shard = unassignedShard();
    await shard.assignSlots([SLOT], 7);
    await evictDurableObject(shard);
    expect(await shard.listSlots()).toEqual([
      { slot: SLOT, state: "owned", mapVersion: 7 },
    ]);
    expect(codeOf(await shard.putValue("probe", "v"))).toBe("ok");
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
    expect(codeOf(await source.putValue("probe", "v"))).toBe("stale_map");
  });
});

describe("slot move protocol", () => {
  it("moves key-value data exactly, across several pages", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    const keys = keysInSlot(SLOT, EXPORT_PAGE_ROWS * 2 + 30);
    for (const key of keys) {
      valueOf(await source.putValue(key, `value of ${key}`));
    }

    const pages = await moveSlot(source, target, SLOT, 2);

    // 2 full pages and a partial one of kv, then one page each for
    // accounts, entries and holds.
    expect(pages.map((page) => page.kv.length)).toEqual([
      EXPORT_PAGE_ROWS,
      EXPORT_PAGE_ROWS,
      30,
      0,
      0,
      0,
    ]);
    for (const key of keys) {
      expect(await target.getValue(key)).toEqual({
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
      valueOf(await source.putValue(key, value));
    }
    const pages = await moveSlot(source, target, SLOT, 2);
    const kvPages = pages.filter((page) => page.kv.length > 0);
    expect(kvPages.length).toBeGreaterThan(2);
    for (const page of kvPages) {
      expect(page.kv.length).toBeLessThan(12);
    }
    for (const key of keys) {
      expect(valueOf(await target.getValue(key))).toBe(value);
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
    valueOf(await target.commitTransfer("x1", alice, "r3"));
    expect(valueOf(await target.getAccount(alice)).balance).toBe(40);
    expect((await target.auditLedger()).pendingHolds).toBe(0);
  });

  it("is frozen on the source and closed on the target during the copy", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    valueOf(await source.putValue("probe", "before"));

    valueOf(await source.beginSlotExport(SLOT));
    valueOf(await target.beginSlotImport(SLOT));
    await copySlot(source, target, SLOT);

    for (const shard of [source, target]) {
      expect(codeOf(await shard.getValue("probe"))).toBe("slot_migrating");
      expect(codeOf(await shard.putValue("probe", "x"))).toBe("slot_migrating");
      expect(codeOf(await shard.deleteValue("probe"))).toBe("slot_migrating");
    }
    // Other slots of the source are unaffected.
    const [other] = keysInSlot((SLOT + 1) % 256, 1) as [string];
    expect(codeOf(await source.putValue(other, "v"))).toBe("ok");

    valueOf(await target.activateSlot(SLOT, 2));
    // Target serves; source is still frozen until it is released.
    expect(valueOf(await target.getValue("probe"))).toBe("before");
    expect(codeOf(await source.getValue("probe"))).toBe("slot_migrating");

    valueOf(await source.releaseSlot(SLOT, 2));
    expect(codeOf(await source.getValue("probe"))).toBe("stale_map");
  });

  it("never has the slot writable on both shards, at any step", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    valueOf(await source.putValue("probe", "v0"));

    /** Tries a write on both shards and returns how many accepted it. */
    const acceptedWrites = async (value: string): Promise<number> => {
      const results = [
        await source.putValue("probe", value),
        await target.putValue("probe", value),
      ];
      return results.filter((result) => result.ok).length;
    };

    const steps: (() => Promise<unknown>)[] = [
      () => source.beginSlotExport(SLOT),
      () => target.beginSlotImport(SLOT),
      () => copySlot(source, target, SLOT),
      () => target.activateSlot(SLOT, 2),
      () => source.releaseSlot(SLOT, 2),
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
    expect(valueOf(await target.getValue("probe"))).toBe("w5");
  });

  it("keeps the frozen state across eviction", async () => {
    const source = await freshShard();
    valueOf(await source.beginSlotExport(SLOT));
    await evictDurableObject(source);
    expect(codeOf(await source.putValue("probe", "v"))).toBe("slot_migrating");
  });

  it("can repeat every step without changing the outcome", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    const keys = keysInSlot(SLOT, 5);
    for (const key of keys) {
      valueOf(await source.putValue(key, key));
    }
    for (let repeat = 0; repeat < 2; repeat++) {
      valueOf(await source.beginSlotExport(SLOT));
    }
    for (let repeat = 0; repeat < 2; repeat++) {
      valueOf(await target.beginSlotImport(SLOT));
      // The whole copy runs twice, and the second beginSlotImport runs
      // after the first copy: it must not throw the copied rows away.
      await copySlot(source, target, SLOT);
    }
    expect(await rowsHeld(target, SLOT)).toBe(keys.length);
    for (let repeat = 0; repeat < 2; repeat++) {
      valueOf(await target.activateSlot(SLOT, 2));
      valueOf(await source.releaseSlot(SLOT, 2));
    }
    for (const key of keys) {
      expect(valueOf(await target.getValue(key))).toBe(key);
    }
    // The second activate did not change the recorded version.
    expect(
      (await target.listSlots()).find((record) => record.slot === SLOT),
    ).toEqual({ slot: SLOT, state: "owned", mapVersion: 2 });
  });

  it("clears leftovers when a slot comes back to a former owner", async () => {
    const first = await freshShard();
    const second = unassignedShard();
    valueOf(await first.putValue("probe", "one"));
    await moveSlot(first, second, SLOT, 2);
    valueOf(await second.putValue("probe", "two"));
    await moveSlot(second, first, SLOT, 3);
    expect(valueOf(await first.getValue("probe"))).toBe("two");
    expect(await rowsHeld(second, SLOT)).toBe(0);
  });

  it("rejects transitions that do not fit the slot's state", async () => {
    const owner = await freshShard();
    const stranger = unassignedShard();
    const conflicts = [
      // Not frozen: its data may still change, so it must not be read out.
      await owner.exportSlotPage(SLOT, FIRST_SLOT_CURSOR),
      await owner.importSlotPage(SLOT, {
        kv: [],
        accounts: [],
        entries: [],
        holds: [],
        next: null,
      }),
      // An owner must not start importing over live data.
      await owner.beginSlotImport(SLOT),
      // Releasing without having frozen first would drop live data.
      await owner.releaseSlot(SLOT, 2),
      await stranger.beginSlotExport(SLOT),
      await stranger.activateSlot(SLOT, 2),
      await stranger.releaseSlot(SLOT, 2),
    ];
    expect(conflicts.map(codeOf)).toEqual(
      new Array(conflicts.length).fill("slot_state_conflict"),
    );
    // Nothing was disturbed.
    expect(codeOf(await owner.putValue("probe", "v"))).toBe("ok");
  });
});
