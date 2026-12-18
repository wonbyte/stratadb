import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ErrorCode, Result } from "../../src/core/errors";
import {
  MAX_ENTRY_PAGE_SIZE,
  type EntryPage,
  type TransferRequest,
} from "../../src/ledger/ledger";
import type { Shard } from "../../src/shard/shard";
import {
  MAX_BALANCE_MINOR,
  MAX_TRANSFER_MINOR,
} from "../../src/core/validation";
import { freshShard, seededRandom } from "../support/helpers";

const REQUEST_ID = "test-request";

/** Returns the error code of a failed result, or "ok". */
function codeOf(result: Result<unknown>): ErrorCode | "ok" {
  return result.ok ? "ok" : result.error.code;
}

/** Returns the value of a result that must have succeeded. */
function valueOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}`);
  }
  return result.value;
}

/**
 * Creates a system account "bank" and the given user accounts, each funded
 * from the bank with `funding` minor units.
 */
async function openAccounts(
  shard: DurableObjectStub<Shard>,
  accountIds: readonly string[],
  funding: number,
): Promise<void> {
  await shard.createAccount("bank", "system");
  for (const accountId of accountIds) {
    await shard.createAccount(accountId, "user");
    if (funding > 0) {
      valueOf(
        await shard.transfer(
          {
            transferId: `fund-${accountId}`,
            fromAccount: "bank",
            toAccount: accountId,
            amount: funding,
          },
          REQUEST_ID,
        ),
      );
    }
  }
}

async function balanceOf(
  shard: DurableObjectStub<Shard>,
  accountId: string,
): Promise<number> {
  return valueOf(await shard.getAccount(accountId)).balance;
}

describe("accounts", () => {
  it("creates an account with a zero balance and version 0", async () => {
    const shard = await freshShard();
    expect(valueOf(await shard.createAccount("alice", "user", "app"))).toEqual({
      account: {
        accountId: "alice",
        kind: "user",
        balance: 0,
        version: 0,
        createdBy: "app",
      },
      created: true,
    });
  });

  it("treats a repeated create as a successful retry", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice"], 500);
    const retry = valueOf(await shard.createAccount("alice", "user"));
    expect(retry.created).toBe(false);
    // The retry returns the current account and did not reset the balance.
    expect(retry.account.balance).toBe(500);
  });

  it("rejects creating an existing account with a different kind", async () => {
    const shard = await freshShard();
    await shard.createAccount("alice", "user");
    expect(codeOf(await shard.createAccount("alice", "system"))).toBe(
      "account_conflict",
    );
  });

  it("reports a missing account", async () => {
    expect(codeOf(await (await freshShard()).getAccount("nobody"))).toBe(
      "account_not_found",
    );
  });

  it("rejects a malformed account id", async () => {
    expect(
      codeOf(await (await freshShard()).createAccount("no spaces", "user")),
    ).toBe("invalid_request");
  });
});

describe("transfers", () => {
  it("moves money and records a debit and a credit", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice", "bob"], 1_000);

    const outcome = valueOf(
      await shard.transfer(
        {
          transferId: "t1",
          fromAccount: "alice",
          toAccount: "bob",
          amount: 250,
        },
        REQUEST_ID,
        "payments",
      ),
    );
    expect(outcome.replayed).toBe(false);
    expect(outcome.transfer).toMatchObject({
      transferId: "t1",
      fromAccount: "alice",
      toAccount: "bob",
      amount: 250,
    });

    expect(valueOf(await shard.getAccount("alice"))).toMatchObject({
      balance: 750,
      version: 2,
    });
    expect(valueOf(await shard.getAccount("bob"))).toMatchObject({
      balance: 1_250,
      version: 2,
    });

    const aliceEntries = valueOf(await shard.listEntries("alice", 0, 10));
    expect(aliceEntries.entries.at(-1)).toEqual({
      version: 2,
      transferId: "t1",
      counterparty: "bob",
      amount: -250,
      balanceAfter: 750,
      by: "payments",
    });
    const bobEntries = valueOf(await shard.listEntries("bob", 0, 10));
    expect(bobEntries.entries.at(-1)).toEqual({
      version: 2,
      transferId: "t1",
      counterparty: "alice",
      amount: 250,
      balanceAfter: 1_250,
      by: "payments",
    });
  });

  it("numbers an account's entries 1, 2, 3, ... with its version", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice", "bob"], 100);
    for (let index = 0; index < 5; index++) {
      valueOf(
        await shard.transfer(
          {
            transferId: `t${index}`,
            fromAccount: "alice",
            toAccount: "bob",
            amount: 1,
          },
          REQUEST_ID,
        ),
      );
    }
    const page = valueOf(await shard.listEntries("alice", 0, 10));
    expect(page.entries.map((entry) => entry.version)).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect(valueOf(await shard.getAccount("alice")).version).toBe(6);
  });

  it("lets a system account go negative but never a user account", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice", "bob"], 100);
    expect(await balanceOf(shard, "bank")).toBe(-200);

    const overdraft = await shard.transfer(
      { transferId: "t1", fromAccount: "alice", toAccount: "bob", amount: 101 },
      REQUEST_ID,
    );
    expect(codeOf(overdraft)).toBe("insufficient_funds");
    expect(await balanceOf(shard, "alice")).toBe(100);
    expect(await balanceOf(shard, "bob")).toBe(100);
  });

  it("allows spending a balance down to exactly zero", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice", "bob"], 100);
    valueOf(
      await shard.transfer(
        {
          transferId: "t1",
          fromAccount: "alice",
          toAccount: "bob",
          amount: 100,
        },
        REQUEST_ID,
      ),
    );
    expect(await balanceOf(shard, "alice")).toBe(0);
  });

  it("leaves no trace of a failed transfer", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice"], 100);
    const before = await shard.auditLedger();

    const missingDestination = await shard.transfer(
      {
        transferId: "t1",
        fromAccount: "alice",
        toAccount: "ghost",
        amount: 10,
      },
      REQUEST_ID,
    );
    expect(codeOf(missingDestination)).toBe("account_not_found");
    const missingSource = await shard.transfer(
      {
        transferId: "t2",
        fromAccount: "ghost",
        toAccount: "alice",
        amount: 10,
      },
      REQUEST_ID,
    );
    expect(codeOf(missingSource)).toBe("account_not_found");

    expect(await shard.auditLedger()).toEqual(before);
  });

  it.each([
    ["zero amount", { amount: 0 }],
    ["negative amount", { amount: -1 }],
    ["fractional amount", { amount: 0.5 }],
    ["amount over the limit", { amount: MAX_TRANSFER_MINOR + 1 }],
    ["transfer to self", { toAccount: "alice" }],
    ["malformed transfer id", { transferId: "bad id" }],
  ])("rejects %s", async (_label, override) => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice", "bob"], 100);
    const request: TransferRequest = {
      transferId: "t1",
      fromAccount: "alice",
      toAccount: "bob",
      amount: 10,
      ...override,
    };
    expect(codeOf(await shard.transfer(request, REQUEST_ID))).toBe(
      "invalid_request",
    );
  });

  it("refuses to push a balance past the safe-integer cap", async () => {
    const shard = await freshShard();
    await shard.createAccount("bank", "system");
    await shard.createAccount("vault", "user");
    // Seed balances right at the cap directly; reaching it through the API
    // would take 4,000 maximum-size transfers.
    await runInDurableObject(shard, (_instance: Shard, state) => {
      state.storage.sql.exec(
        "UPDATE accounts SET balance = ? WHERE account_id = 'vault'",
        MAX_BALANCE_MINOR,
      );
    });
    const overflow = await shard.transfer(
      { transferId: "t1", fromAccount: "bank", toAccount: "vault", amount: 1 },
      REQUEST_ID,
    );
    expect(codeOf(overflow)).toBe("balance_limit_exceeded");
  });
});

describe("idempotency", () => {
  const request: TransferRequest = {
    transferId: "pay-1",
    fromAccount: "alice",
    toAccount: "bob",
    amount: 300,
  };

  it("applies a retried transfer exactly once", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice", "bob"], 1_000);

    const first = valueOf(await shard.transfer(request, REQUEST_ID));
    const retry = valueOf(await shard.transfer(request, "another-request"));

    expect(first.replayed).toBe(false);
    expect(retry.replayed).toBe(true);
    expect(retry.transfer).toEqual(first.transfer);
    expect(await balanceOf(shard, "alice")).toBe(700);
    expect(await balanceOf(shard, "bob")).toBe(1_300);
  });

  /**
   * Leaves `request` committed as a cross-shard transfer whose leg on
   * `lostAccount` was lost to a restore: the other leg prepared and
   * committed, the lost one committed unprepared (transfer_not_prepared,
   * a tombstone left), both accounts now on this shard.
   */
  async function commitWithLostLeg(
    shard: DurableObjectStub<Shard>,
    lostAccount: "alice" | "bob",
  ): Promise<void> {
    const debit = {
      transferId: request.transferId,
      accountId: request.fromAccount,
      counterparty: request.toAccount,
      amount: -request.amount,
      attempt: 1,
    };
    const credit = {
      transferId: request.transferId,
      accountId: request.toAccount,
      counterparty: request.fromAccount,
      amount: request.amount,
      attempt: 1,
    };
    const [kept, lost] =
      lostAccount === "bob" ? [debit, credit] : [credit, debit];
    expect(valueOf(await shard.prepareTransfer(kept, REQUEST_ID))).toBe(
      "prepared",
    );
    valueOf(await shard.commitTransfer(kept, REQUEST_ID));
    expect(codeOf(await shard.commitTransfer(lost, REQUEST_ID))).toBe(
      "transfer_not_prepared",
    );
    // The lost attempt's late prepare is refused by its tombstone.
    expect(codeOf(await shard.prepareTransfer(lost, REQUEST_ID))).toBe(
      "transfer_in_progress",
    );
  }

  it("puts a leg lost to a restore right when the transfer is sent again", async () => {
    for (const lostAccount of ["bob", "alice"] as const) {
      const shard = await freshShard();
      await openAccounts(shard, ["alice", "bob"], 1_000);
      await commitWithLostLeg(shard, lostAccount);
      expect(
        (await balanceOf(shard, "alice")) + (await balanceOf(shard, "bob")),
      ).toBe(lostAccount === "bob" ? 1_700 : 2_300);
      // Sent again: the missing leg alone is applied, once.
      const healed = valueOf(await shard.transfer(request, REQUEST_ID));
      expect(healed.replayed).toBe(false);
      expect(await balanceOf(shard, "alice")).toBe(700);
      expect(await balanceOf(shard, "bob")).toBe(1_300);
      expect(valueOf(await shard.transfer(request, REQUEST_ID)).replayed).toBe(
        true,
      );
      expect(await balanceOf(shard, "alice")).toBe(700);
      expect(await balanceOf(shard, "bob")).toBe(1_300);
    }
  });

  it("refuses to put a lost debit right that the account can no longer cover", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice", "bob"], 1_000);
    await commitWithLostLeg(shard, "alice");
    // Alice spends what she had before the transfer is sent again.
    valueOf(
      await shard.transfer(
        {
          transferId: "spend",
          fromAccount: "alice",
          toAccount: "bob",
          amount: 900,
        },
        REQUEST_ID,
      ),
    );
    expect(codeOf(await shard.transfer(request, REQUEST_ID))).toBe(
      "insufficient_funds",
    );
    expect(await balanceOf(shard, "alice")).toBe(100);
    expect(await balanceOf(shard, "bob")).toBe(2_200);
    // A leg applied with other parameters is still a conflict.
    expect(
      codeOf(await shard.transfer({ ...request, amount: 301 }, REQUEST_ID)),
    ).toBe("idempotency_conflict");
  });

  it("replays even when the balance could no longer cover the amount", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice", "bob"], 300);
    valueOf(await shard.transfer(request, REQUEST_ID));
    expect(await balanceOf(shard, "alice")).toBe(0);
    // A fresh evaluation would fail with insufficient_funds; a replay must
    // return the stored success instead.
    expect(valueOf(await shard.transfer(request, REQUEST_ID)).replayed).toBe(
      true,
    );
  });

  it("rejects reuse of a transfer id with different parameters", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice", "bob"], 1_000);
    valueOf(await shard.transfer(request, REQUEST_ID));

    for (const changed of [
      { ...request, amount: 301 },
      { ...request, toAccount: "bank" },
      { ...request, fromAccount: "bank" },
      // The same id in the opposite direction is a different transfer too.
      { ...request, fromAccount: "bob", toAccount: "alice" },
    ]) {
      expect(codeOf(await shard.transfer(changed, REQUEST_ID))).toBe(
        "idempotency_conflict",
      );
    }
    expect(await balanceOf(shard, "alice")).toBe(700);
  });

  it("does not remember a failed transfer, so a later retry can succeed", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice", "bob"], 0);
    expect(codeOf(await shard.transfer(request, REQUEST_ID))).toBe(
      "insufficient_funds",
    );
    valueOf(
      await shard.transfer(
        {
          transferId: "top-up",
          fromAccount: "bank",
          toAccount: "alice",
          amount: 300,
        },
        REQUEST_ID,
      ),
    );
    expect(valueOf(await shard.transfer(request, REQUEST_ID)).replayed).toBe(
      false,
    );
  });

  it("commits once when the same transfer is sent many times at once", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice", "bob"], 1_000);
    const outcomes = await Promise.all(
      Array.from({ length: 20 }, () => shard.transfer(request, REQUEST_ID)),
    );
    const committed = outcomes.filter(
      (outcome) => outcome.ok && !outcome.value.replayed,
    );
    expect(committed).toHaveLength(1);
    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
    expect(await balanceOf(shard, "alice")).toBe(700);
  });

  it("remembers a transfer across an eviction", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice", "bob"], 1_000);
    const first = valueOf(await shard.transfer(request, REQUEST_ID));
    await evictDurableObject(shard);
    const retry = valueOf(await shard.transfer(request, REQUEST_ID));
    expect(retry).toEqual({ transfer: first.transfer, replayed: true });
    expect(await balanceOf(shard, "alice")).toBe(700);
  });
});

describe("entry pagination", () => {
  it("pages through an account's history without gaps or repeats", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice", "bob"], 1_000);
    for (let index = 0; index < 7; index++) {
      await shard.transfer(
        {
          transferId: `t${index}`,
          fromAccount: "alice",
          toAccount: "bob",
          amount: 1,
        },
        REQUEST_ID,
      );
    }

    const seen: string[] = [];
    let after: number | null = 0;
    let pages = 0;
    while (after !== null) {
      const page: EntryPage = valueOf(
        await shard.listEntries("alice", after, 3),
      );
      seen.push(...page.entries.map((entry) => entry.transferId));
      after = page.nextAfter;
      pages += 1;
    }
    // 1 funding entry + 7 transfers = 8 entries, in pages of 3, 3 and 2.
    expect(pages).toBe(3);
    expect(seen).toEqual([
      "fund-alice",
      ...Array.from({ length: 7 }, (_, index) => `t${index}`),
    ]);
  });

  it("returns an empty final page for an account with no entries", async () => {
    const shard = await freshShard();
    await shard.createAccount("alice", "user");
    expect(valueOf(await shard.listEntries("alice", 0, 10))).toEqual({
      entries: [],
      nextAfter: null,
    });
  });

  it("validates the page parameters and the account", async () => {
    const shard = await freshShard();
    await shard.createAccount("alice", "user");
    expect(codeOf(await shard.listEntries("alice", 0, 0))).toBe(
      "invalid_request",
    );
    expect(
      codeOf(await shard.listEntries("alice", 0, MAX_ENTRY_PAGE_SIZE + 1)),
    ).toBe("invalid_request");
    expect(codeOf(await shard.listEntries("alice", -1, 10))).toBe(
      "invalid_request",
    );
    expect(codeOf(await shard.listEntries("ghost", 0, 10))).toBe(
      "account_not_found",
    );
  });
});

describe("audit", () => {
  it("detects a balance that was changed outside a transfer", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice"], 100);
    expect((await shard.auditLedger()).consistent).toBe(true);

    await runInDurableObject(shard, (_instance: Shard, state) => {
      state.storage.sql.exec(
        "UPDATE accounts SET balance = balance + 1 WHERE account_id = 'alice'",
      );
    });
    const audit = await shard.auditLedger();
    expect(audit.consistent).toBe(false);
    expect(audit.balanceSum).toBe(1);
    expect(audit.mismatchedAccounts).toBe(1);
  });

  it("detects a missing entry", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice"], 100);
    await runInDurableObject(shard, (_instance: Shard, state) => {
      state.storage.sql.exec("DELETE FROM entries WHERE account_id = 'bank'");
    });
    const audit = await shard.auditLedger();
    expect(audit.consistent).toBe(false);
    // The bank's balance and version no longer match its (empty) history.
    expect(audit.mismatchedAccounts).toBe(1);
    expect(audit.entrySum).toBe(100);
  });

  it("sums balances past SQLite's 64-bit SUM exactly", async () => {
    // 2,400 accounts at the largest balance hold 9.6e18 minor units, past
    // 2^63 - 1: SQLite's SUM() fails with "integer overflow" on them.
    const shard = await freshShard();
    await shard.auditLedger();
    await runInDurableObject(shard, (_instance: Shard, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2400)
         INSERT INTO accounts (account_id, slot, kind, balance, version)
         SELECT 'rich-' || i, 0, 'user', ?, 1 FROM n`,
        MAX_BALANCE_MINOR,
      );
      sql.exec(
        `INSERT INTO entries
           (account_id, version, slot, transfer_id, counterparty, amount, balance_after)
         SELECT account_id, 1, 0, 'mint-' || account_id, 'elsewhere', balance, balance
         FROM accounts WHERE account_id LIKE 'rich-%'`,
      );
    });
    const audit = await shard.auditLedger();
    expect(audit.mismatchedAccounts).toBe(0);
    expect(audit.consistent).toBe(true);
    expect(audit.balanceSum).toBe(audit.entrySum);
  });

  it("detects a user account below zero", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["alice"], 100);
    await runInDurableObject(shard, (_instance: Shard, state) => {
      // Rebuild the table without its CHECK constraint to plant the fault.
      state.storage.sql.exec("ALTER TABLE accounts RENAME TO accounts_old");
      state.storage.sql.exec(
        "CREATE TABLE accounts AS SELECT * FROM accounts_old",
      );
      state.storage.sql.exec(
        "UPDATE accounts SET balance = -1 WHERE account_id = 'alice'",
      );
    });
    const audit = await shard.auditLedger();
    expect(audit.overdrawnUserAccounts).toBe(1);
    expect(audit.consistent).toBe(false);
  });
});

/**
 * The acceptance test of the ledger step: total money stays constant under
 * concurrent transfers and retried requests, and survives eviction.
 */
describe("invariant under concurrency, retries and eviction", () => {
  const ACCOUNTS = ["a", "b", "c", "d", "e", "f"];
  const FUNDING = 1_000;
  const ROUNDS = 6;
  const TRANSFERS_PER_ROUND = 60;
  /** Chance that a transfer is also sent a second and third time. */
  const DUPLICATE_RATE = 0.4;
  /** Large enough that a good share of transfers fail for lack of funds. */
  const MAX_AMOUNT = 900;

  it("keeps the sum of all balances at zero and applies each transfer once", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ACCOUNTS, FUNDING);
    const random = seededRandom(20261130);
    const pick = (): string =>
      // Indexing is safe: the index is always below ACCOUNTS.length.
      ACCOUNTS[Math.floor(random() * ACCOUNTS.length)] as string;

    /** Expected balances, built only from transfers reported as committed. */
    const expected = new Map(ACCOUNTS.map((id) => [id, FUNDING]));
    const committedIds = new Set<string>();
    let failures = 0;

    for (let round = 0; round < ROUNDS; round++) {
      const requests: TransferRequest[] = [];
      for (let index = 0; index < TRANSFERS_PER_ROUND; index++) {
        const fromAccount = pick();
        let toAccount = pick();
        while (toAccount === fromAccount) {
          toAccount = pick();
        }
        const request: TransferRequest = {
          transferId: `r${round}-t${index}`,
          fromAccount,
          toAccount,
          amount: 1 + Math.floor(random() * MAX_AMOUNT),
        };
        requests.push(request);
        if (random() < DUPLICATE_RATE) {
          requests.push(request, request);
        }
      }

      // All requests of a round are in flight at once, duplicates included.
      const outcomes = await Promise.all(
        requests.map((request) => shard.transfer(request, REQUEST_ID)),
      );

      outcomes.forEach((outcome, index) => {
        // Safe: outcomes and requests have the same length.
        const request = requests[index] as TransferRequest;
        if (!outcome.ok) {
          expect(outcome.error.code).toBe("insufficient_funds");
          failures += 1;
          return;
        }
        if (committedIds.has(request.transferId)) {
          return;
        }
        committedIds.add(request.transferId);
        expected.set(
          request.fromAccount,
          (expected.get(request.fromAccount) ?? 0) - request.amount,
        );
        expected.set(
          request.toAccount,
          (expected.get(request.toAccount) ?? 0) + request.amount,
        );
      });

      // Drop all in-memory state between rounds; only SQLite may carry over.
      await evictDurableObject(shard);

      const audit = await shard.auditLedger();
      expect(audit.consistent).toBe(true);
      expect(audit.balanceSum).toBe(0);
      // Two entries for each funding transfer and each distinct committed
      // transfer, and not one more.
      expect(audit.entryCount).toBe(2 * (ACCOUNTS.length + committedIds.size));
    }

    // The test is only meaningful if both paths were exercised.
    expect(committedIds.size).toBeGreaterThan(50);
    expect(failures).toBeGreaterThan(10);

    let userTotal = 0;
    for (const accountId of ACCOUNTS) {
      const balance = await balanceOf(shard, accountId);
      expect(balance).toBe(expected.get(accountId));
      expect(balance).toBeGreaterThanOrEqual(0);
      userTotal += balance;
    }
    // Money was only moved around: users still hold exactly what the bank
    // paid in.
    expect(userTotal).toBe(ACCOUNTS.length * FUNDING);
    expect(await balanceOf(shard, "bank")).toBe(-ACCOUNTS.length * FUNDING);
  });

  it("gives every duplicate of a committed transfer the same result", async () => {
    const shard = await freshShard();
    await openAccounts(shard, ["a", "b"], 10_000);
    const requests = Array.from({ length: 30 }, (_, index) => ({
      transferId: `t${index % 10}`,
      fromAccount: "a",
      toAccount: "b",
      amount: 1 + (index % 10),
    }));
    const outcomes = await Promise.all(
      requests.map((request) => shard.transfer(request, REQUEST_ID)),
    );
    const committed = outcomes.filter((outcome) => !valueOf(outcome).replayed);
    expect(committed).toHaveLength(10);
    // Each transfer id left exactly one entry in the receiving account.
    const history = valueOf(await shard.listEntries("b", 1, 100));
    expect(history.entries.map((entry) => entry.transferId).sort()).toEqual(
      Array.from({ length: 10 }, (_, index) => `t${index}`).sort(),
    );
    // 1 + 2 + ... + 10 = 55 moved exactly once.
    expect(await balanceOf(shard, "b")).toBe(10_055);
  });
});
