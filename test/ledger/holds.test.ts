import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ErrorCode, Result } from "../../src/core/errors";
import type { TransferLeg } from "../../src/ledger/holds";
import type { Shard } from "../../src/shard/shard";
import { MAX_BALANCE_MINOR } from "../../src/core/validation";
import { freshShard } from "../support/helpers";
import { runtimeNow } from "../support/clock";

const REQUEST_ID = "test-request";

function codeOf(result: Result<unknown>): ErrorCode | "ok" {
  return result.ok ? "ok" : result.error.code;
}

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}`);
  }
  return result.value;
}

/**
 * A shard with a system account "bank" and user accounts "alice" and "bob",
 * each funded with 100. "remote" stands for an account on another shard:
 * it only ever appears as a counterparty.
 */
async function openShard(): Promise<DurableObjectStub<Shard>> {
  const shard = await freshShard();
  valueOf(await shard.createAccount("bank", "system"));
  for (const user of ["alice", "bob"]) {
    valueOf(await shard.createAccount(user, "user"));
    valueOf(
      await shard.transfer(
        {
          transferId: `fund-${user}`,
          fromAccount: "bank",
          toAccount: user,
          amount: 100,
        },
        REQUEST_ID,
      ),
    );
  }
  return shard;
}

function debit(transferId: string, amount: number): TransferLeg {
  return {
    transferId,
    accountId: "alice",
    counterparty: "remote",
    amount: -amount,
    attempt: 1,
    by: "agent",
  };
}

function credit(transferId: string, amount: number): TransferLeg {
  return {
    transferId,
    accountId: "alice",
    counterparty: "remote",
    amount,
    attempt: 1,
  };
}

async function balanceOf(
  shard: DurableObjectStub<Shard>,
  accountId: string,
): Promise<number> {
  return valueOf(await shard.getAccount(accountId)).balance;
}

describe("prepare", () => {
  it("reserves funds without changing the balance", async () => {
    const shard = await openShard();
    expect(
      valueOf(await shard.prepareTransfer(debit("x1", 70), REQUEST_ID)),
    ).toBe("prepared");
    expect(await balanceOf(shard, "alice")).toBe(100);
    expect((await shard.auditLedger()).pendingHolds).toBe(1);
  });

  it("counts held debits as spent, for prepares and for local transfers", async () => {
    const shard = await openShard();
    valueOf(await shard.prepareTransfer(debit("x1", 70), REQUEST_ID));

    // Only 30 remains spendable.
    expect(
      codeOf(await shard.prepareTransfer(debit("x2", 31), REQUEST_ID)),
    ).toBe("insufficient_funds");
    const local = await shard.transfer(
      { transferId: "t1", fromAccount: "alice", toAccount: "bob", amount: 31 },
      REQUEST_ID,
    );
    expect(codeOf(local)).toBe("insufficient_funds");

    expect(
      valueOf(await shard.prepareTransfer(debit("x3", 30), REQUEST_ID)),
    ).toBe("prepared");
  });

  it("does not let a held credit be spent before it is committed", async () => {
    const shard = await openShard();
    valueOf(await shard.prepareTransfer(credit("x1", 500), REQUEST_ID));
    // The 500 may still be aborted, so alice can spend only her own 100.
    expect(
      codeOf(await shard.prepareTransfer(debit("x2", 101), REQUEST_ID)),
    ).toBe("insufficient_funds");
  });

  it("counts held credits toward the balance cap", async () => {
    const shard = await openShard();
    const nearCap = MAX_BALANCE_MINOR - 100 - 10;
    valueOf(await shard.prepareTransfer(credit("x1", nearCap), REQUEST_ID));
    // Balance 100 + held nearCap leaves room for exactly 10 more.
    expect(
      codeOf(await shard.prepareTransfer(credit("x2", 11), REQUEST_ID)),
    ).toBe("balance_limit_exceeded");
    expect(
      codeOf(await shard.prepareTransfer(credit("x3", 10), REQUEST_ID)),
    ).toBe("ok");
  });

  it("is idempotent, and reports a leg that is already in the ledger", async () => {
    const shard = await openShard();
    for (let repeat = 0; repeat < 3; repeat++) {
      expect(
        valueOf(await shard.prepareTransfer(debit("x1", 70), REQUEST_ID)),
      ).toBe("prepared");
    }
    expect((await shard.auditLedger()).pendingHolds).toBe(1);

    valueOf(await shard.commitTransfer(debit("x1", 70), REQUEST_ID));
    expect(
      valueOf(await shard.prepareTransfer(debit("x1", 70), REQUEST_ID)),
    ).toBe("applied");
    expect((await shard.auditLedger()).pendingHolds).toBe(0);
    expect(await balanceOf(shard, "alice")).toBe(30);
  });

  it("refuses the same transfer id with different parameters", async () => {
    const shard = await openShard();
    valueOf(await shard.prepareTransfer(debit("x1", 70), REQUEST_ID));
    for (const changed of [
      debit("x1", 71),
      { ...debit("x1", 70), counterparty: "other" },
      credit("x1", 70),
    ]) {
      expect(codeOf(await shard.prepareTransfer(changed, REQUEST_ID))).toBe(
        "idempotency_conflict",
      );
    }
    valueOf(await shard.commitTransfer(debit("x1", 70), REQUEST_ID));
    expect(
      codeOf(await shard.prepareTransfer(debit("x1", 71), REQUEST_ID)),
    ).toBe("idempotency_conflict");
  });

  it("votes no for a missing account", async () => {
    const shard = await openShard();
    const leg = { ...debit("x1", 1), accountId: "ghost" };
    expect(codeOf(await shard.prepareTransfer(leg, REQUEST_ID))).toBe(
      "account_not_found",
    );
    expect((await shard.auditLedger()).pendingHolds).toBe(0);
  });

  it("lets a system account's debit leg go negative", async () => {
    const shard = await openShard();
    const leg = { ...debit("x1", 5_000), accountId: "bank" };
    expect(valueOf(await shard.prepareTransfer(leg, REQUEST_ID))).toBe(
      "prepared",
    );
  });

  it("keeps the promise across an eviction", async () => {
    const shard = await openShard();
    valueOf(await shard.prepareTransfer(debit("x1", 70), REQUEST_ID));
    await evictDurableObject(shard);
    expect(
      codeOf(await shard.prepareTransfer(debit("x2", 31), REQUEST_ID)),
    ).toBe("insufficient_funds");
    valueOf(await shard.commitTransfer(debit("x1", 70), REQUEST_ID));
    expect(await balanceOf(shard, "alice")).toBe(30);
  });
});

describe("commit and abort", () => {
  it("commit writes the entry and releases the hold, once", async () => {
    const shard = await openShard();
    valueOf(await shard.prepareTransfer(debit("x1", 70), REQUEST_ID));
    for (let repeat = 0; repeat < 3; repeat++) {
      valueOf(await shard.commitTransfer(debit("x1", 70), REQUEST_ID));
    }
    expect(await balanceOf(shard, "alice")).toBe(30);
    const history = valueOf(await shard.listEntries("alice", 0, 10));
    expect(history.entries.at(-1)).toEqual({
      version: 2,
      transferId: "x1",
      counterparty: "remote",
      amount: -70,
      balanceAfter: 30,
      // The client recorded with the hold at prepare, carried to the entry.
      by: "agent",
    });
    const audit = await shard.auditLedger();
    expect(audit.pendingHolds).toBe(0);
    expect(audit.consistent).toBe(true);
  });

  it("abort releases the hold and changes nothing else", async () => {
    const shard = await openShard();
    const before = await shard.auditLedger();
    valueOf(await shard.prepareTransfer(debit("x1", 70), REQUEST_ID));
    for (let repeat = 0; repeat < 3; repeat++) {
      valueOf(await shard.abortTransfer(debit("x1", 70), REQUEST_ID));
    }
    expect(await shard.auditLedger()).toEqual(before);
    // The funds are spendable again.
    expect(
      codeOf(await shard.prepareTransfer(debit("x2", 100), REQUEST_ID)),
    ).toBe("ok");
  });

  it("abort of a leg that was never prepared is a no-op", async () => {
    const shard = await openShard();
    expect(codeOf(await shard.abortTransfer(debit("x1", 70), REQUEST_ID))).toBe(
      "ok",
    );
  });

  it("refuses to commit a leg that was never prepared", async () => {
    const shard = await openShard();
    expect(
      codeOf(await shard.commitTransfer(debit("x1", 70), REQUEST_ID)),
    ).toBe("transfer_not_prepared");
    expect(await balanceOf(shard, "alice")).toBe(100);
  });

  it("an abort that arrives after the commit does not undo it", async () => {
    const shard = await openShard();
    valueOf(await shard.prepareTransfer(debit("x1", 70), REQUEST_ID));
    valueOf(await shard.commitTransfer(debit("x1", 70), REQUEST_ID));
    valueOf(await shard.abortTransfer(debit("x1", 70), REQUEST_ID));
    expect(await balanceOf(shard, "alice")).toBe(30);
  });
});

describe("attempts", () => {
  it("only aborts the hold of the same attempt, and commits none of a newer one", async () => {
    const shard = await openShard();
    const later = { ...debit("x1", 70), attempt: 2 };
    valueOf(await shard.prepareTransfer(later, REQUEST_ID));

    // An abort or commit for another, earlier attempt does not touch it.
    valueOf(await shard.abortTransfer(debit("x1", 70), REQUEST_ID));
    expect((await shard.auditLedger()).pendingHolds).toBe(1);
    expect(
      codeOf(await shard.commitTransfer(debit("x1", 70), REQUEST_ID)),
    ).toBe("transfer_not_prepared");
    expect(await balanceOf(shard, "alice")).toBe(100);

    valueOf(await shard.commitTransfer(later, REQUEST_ID));
    expect(await balanceOf(shard, "alice")).toBe(30);
  });

  it("commits the same leg held by an earlier attempt, as prepare would have adopted it", async () => {
    // A promoted copy restored to before attempt 2's prepare adopted the
    // hold: attempt 2's commit applies exactly the entry it would have.
    const shard = await openShard();
    valueOf(await shard.prepareTransfer(debit("x1", 70), REQUEST_ID));
    const later = { ...debit("x1", 70), attempt: 2 };
    valueOf(await shard.abortTransfer(later, REQUEST_ID));
    expect((await shard.auditLedger()).pendingHolds).toBe(1);
    valueOf(await shard.commitTransfer(later, REQUEST_ID));
    expect(await balanceOf(shard, "alice")).toBe(30);
    expect((await shard.auditLedger()).pendingHolds).toBe(0);
    // Not a different leg under an earlier attempt.
    valueOf(await shard.prepareTransfer(debit("x2", 10), REQUEST_ID));
    expect(
      codeOf(
        await shard.commitTransfer(
          { ...debit("x2", 11), attempt: 2 },
          REQUEST_ID,
        ),
      ),
    ).toBe("transfer_not_prepared");
  });

  it("gives an adopted hold back to its own attempt when the adopting attempt aborts", async () => {
    const shard = await openShard();
    valueOf(await shard.prepareTransfer(debit("x1", 70), REQUEST_ID));
    const second = { ...debit("x1", 70), attempt: 2 };
    valueOf(await shard.prepareTransfer(second, REQUEST_ID));
    // Attempt 2 aborts: the hold was attempt 1's, whose outcome this abort
    // does not know. It stays, as attempt 1's, due for an in-doubt check.
    valueOf(await shard.abortTransfer(second, REQUEST_ID));
    const holds = await runInDurableObject(shard, (_instance, state) =>
      state.storage.sql
        .exec<{
          attempt: number;
          adopted_from: number | null;
          check_at: number;
        }>("SELECT attempt, adopted_from, check_at FROM holds")
        .toArray(),
    );
    expect(holds).toHaveLength(1);
    // Marked as given back (adopted_from its own attempt).
    expect(holds[0]).toMatchObject({ attempt: 1, adopted_from: 1 });
    expect(holds[0]?.check_at).toBeLessThanOrEqual(runtimeNow());
    // A repeated abort of attempt 2 changes nothing. Nor does an abort
    // message of attempt 1: on a promoted copy behind the coordinator, a
    // later attempt may have committed the hold, so only the in-doubt
    // check, which asks about the transfer as it is, drops it.
    valueOf(await shard.abortTransfer(second, REQUEST_ID));
    valueOf(await shard.abortTransfer(debit("x1", 70), REQUEST_ID));
    expect((await shard.auditLedger()).pendingHolds).toBe(1);
    await runInDurableObject(shard, (_instance, state) => {
      state.storage.sql.exec("UPDATE holds SET check_at = 0");
    });
    await runDurableObjectAlarm(shard);
    expect((await shard.auditLedger()).pendingHolds).toBe(0);
    expect(await balanceOf(shard, "alice")).toBe(100);
  });

  it("lets a newer attempt adopt a hold, and an older one never take it back", async () => {
    const shard = await openShard();
    valueOf(await shard.prepareTransfer(debit("x1", 70), REQUEST_ID));
    const second = { ...debit("x1", 70), attempt: 2 };
    expect(valueOf(await shard.prepareTransfer(second, REQUEST_ID))).toBe(
      "prepared",
    );
    // A late prepare from attempt 1 must not downgrade the hold, and is not
    // told it holds a reservation...
    expect(
      codeOf(await shard.prepareTransfer(debit("x1", 70), REQUEST_ID)),
    ).toBe("transfer_in_progress");
    // ...so attempt 1's abort cannot remove what attempt 2 relies on.
    valueOf(await shard.abortTransfer(debit("x1", 70), REQUEST_ID));
    expect((await shard.auditLedger()).pendingHolds).toBe(1);
    valueOf(await shard.commitTransfer(second, REQUEST_ID));
    expect(await balanceOf(shard, "alice")).toBe(30);
  });

  it("refuses to commit a different leg under the same transfer id", async () => {
    const shard = await openShard();
    valueOf(await shard.prepareTransfer(debit("x1", 70), REQUEST_ID));
    expect(
      codeOf(await shard.commitTransfer(debit("x1", 71), REQUEST_ID)),
    ).toBe("transfer_not_prepared");
    expect(await balanceOf(shard, "alice")).toBe(100);
  });
});

describe("tombstones of lost legs", () => {
  it("refuses a late prepare of a lost leg's attempt, and expires", async () => {
    const shard = await openShard();
    const leg = { ...credit("lost", 10), attempt: 5 };
    expect(codeOf(await shard.commitTransfer(leg, REQUEST_ID))).toBe(
      "transfer_not_prepared",
    );
    for (const attempt of [4, 5]) {
      expect(
        codeOf(await shard.prepareTransfer({ ...leg, attempt }, REQUEST_ID)),
      ).toBe("transfer_in_progress");
    }
    expect((await shard.auditLedger()).pendingHolds).toBe(0);
    // A later commit recording the leg lost again raises the attempt.
    expect(
      codeOf(await shard.commitTransfer({ ...leg, attempt: 7 }, REQUEST_ID)),
    ).toBe("transfer_not_prepared");
    expect(
      codeOf(await shard.prepareTransfer({ ...leg, attempt: 6 }, REQUEST_ID)),
    ).toBe("transfer_in_progress");

    // Expired, the alarm deletes it.
    await runInDurableObject(shard, async (instance: Shard, state) => {
      state.storage.sql.exec("UPDATE lost_legs SET expires_at = 1");
      await instance.alarm();
      expect(
        state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM lost_legs")
          .one().n,
      ).toBe(0);
    });
    expect(
      valueOf(await shard.prepareTransfer({ ...leg, attempt: 6 }, REQUEST_ID)),
    ).toBe("prepared");
  });

  it("leaves no tombstone for a leg applied or held with other parameters", async () => {
    const shard = await openShard();
    const leg = credit("other", 10);
    valueOf(await shard.prepareTransfer(leg, REQUEST_ID));
    expect(
      codeOf(await shard.commitTransfer({ ...leg, amount: 11 }, REQUEST_ID)),
    ).toBe("transfer_not_prepared");
    await runInDurableObject(shard, (_instance: Shard, state) => {
      expect(
        state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM lost_legs")
          .one().n,
      ).toBe(0);
    });
  });
});

describe("single-shard transfers and holds", () => {
  it("steps aside when the same transfer id is in flight as a prepared leg", async () => {
    const shard = await openShard();
    valueOf(
      await shard.prepareTransfer(
        {
          transferId: "x1",
          accountId: "alice",
          counterparty: "bob",
          amount: -10,
          attempt: 1,
        },
        REQUEST_ID,
      ),
    );
    const local = await shard.transfer(
      { transferId: "x1", fromAccount: "alice", toAccount: "bob", amount: 10 },
      REQUEST_ID,
    );
    expect(codeOf(local)).toBe("transfer_in_progress");
    expect(await balanceOf(shard, "alice")).toBe(100);
    expect(await balanceOf(shard, "bob")).toBe(100);
  });

  it("recognises a transfer committed leg by leg as a replay", async () => {
    const shard = await openShard();
    const legs: TransferLeg[] = [
      {
        transferId: "x1",
        accountId: "alice",
        counterparty: "bob",
        amount: -10,
        attempt: 1,
      },
      {
        transferId: "x1",
        accountId: "bob",
        counterparty: "alice",
        amount: 10,
        attempt: 1,
      },
    ];
    for (const leg of legs) {
      valueOf(await shard.prepareTransfer(leg, REQUEST_ID));
    }
    for (const leg of legs) {
      valueOf(await shard.commitTransfer(leg, REQUEST_ID));
    }
    const replay = valueOf(
      await shard.transfer(
        {
          transferId: "x1",
          fromAccount: "alice",
          toAccount: "bob",
          amount: 10,
        },
        REQUEST_ID,
      ),
    );
    expect(replay.replayed).toBe(true);
    expect(await balanceOf(shard, "alice")).toBe(90);
    expect(await balanceOf(shard, "bob")).toBe(110);
  });
});
