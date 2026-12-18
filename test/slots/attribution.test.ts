/**
 * Attribution travels with a slot (THREAT-MODEL.md, I28): the client
 * recorded with a version, an account and an entry is copied by a slot
 * move (slot-data.ts), so that the change feed and the ledger on the new
 * owner still name it.
 */
import { describe, expect, it } from "vitest";
import type { Result } from "../../src/core/errors";
import { slotOf } from "../../src/slots/partition";
import {
  autoKey,
  freshShard,
  moveSlot,
  unassignedShard,
  unique,
} from "../support/helpers";

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}`);
  }
  return result.value;
}

describe("a slot move", () => {
  it("keeps who wrote each version, opened each account and made each entry", async () => {
    const source = await freshShard();
    const tag = unique("mv");
    const prefix = `{${tag}}:`;
    const slot = slotOf(prefix);
    valueOf(
      await source.putValue(`${prefix}k`, "v", { kind: "any" }, autoKey(), {
        by: "agent",
      }),
    );
    // Accounts in the same slot: their ids hash to it.
    const ids: string[] = [];
    for (let index = 0; ids.length < 2; index++) {
      const id = `${tag}-${index}`;
      if (slotOf(id) === slot) {
        ids.push(id);
      }
    }
    const [bank, user] = ids;
    if (bank === undefined || user === undefined) {
      throw new Error("two account ids in the slot");
    }
    valueOf(await source.createAccount(bank, "system", "ops"));
    valueOf(await source.createAccount(user, "user", "agent"));
    valueOf(
      await source.transfer(
        {
          transferId: unique("t"),
          fromAccount: bank,
          toAccount: user,
          amount: 5,
        },
        "test",
        "payments",
      ),
    );

    const target = unassignedShard();
    await moveSlot(source, target, slot, 2);

    const feed = valueOf(
      await target.kvChanges({ prefix, from: 0, limit: 100, waitMs: 0 }),
    );
    expect(feed.changes.map((change) => change.by)).toEqual(["agent"]);
    expect(valueOf(await target.getAccount(user)).createdBy).toBe("agent");
    expect(valueOf(await target.getAccount(bank)).createdBy).toBe("ops");
    const entries = valueOf(await target.listEntries(user, 0, 10));
    expect(entries.entries.map((entry) => entry.by)).toEqual(["payments"]);
  });
});
