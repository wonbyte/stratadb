import { evictDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type {
  Account,
  EntryPage,
  LedgerAudit,
  Transfer,
} from "../../src/ledger/ledger";
import { INITIAL_SHARD_COUNT, shardNames } from "../../src/cluster/shard-map";
import {
  call,
  callJson,
  seededRandom,
  unique,
  uniqueOnShard,
  type ErrorBody,
} from "../support/helpers";

/**
 * Storage is shared by all tests in this file, so each test uses its own
 * account ids, and audits (which cover whole shards) only assert facts that
 * hold no matter what other tests did.
 *
 * Most tests here place their accounts on one shard with `uniqueOnShard`,
 * to exercise the single-shard path; coordinator.test.ts covers transfers
 * that span shards.
 */

/** The shard the money-moving tests in this file use. */
const HOME_SHARD = "shard-1";

/** Audits every shard of the initial map. */
function auditAllShards(): Promise<LedgerAudit[]> {
  return Promise.all(
    shardNames(INITIAL_SHARD_COUNT).map((name) =>
      env.SHARD.getByName(name).auditLedger(),
    ),
  );
}

async function createAccount(
  accountId: string,
  kind?: "user" | "system",
): Promise<Response> {
  return callJson(
    "PUT",
    `/ledger/accounts/${accountId}`,
    kind === undefined ? {} : { kind },
  );
}

function postTransfer(
  transferId: string,
  fromAccount: string,
  toAccount: string,
  amount: unknown,
): Promise<Response> {
  return callJson(
    "POST",
    "/ledger/transfers",
    { fromAccount, toAccount, amount },
    { "idempotency-key": transferId },
  );
}

async function readAccount(accountId: string): Promise<Account> {
  const response = await call(`/ledger/accounts/${accountId}`);
  expect(response.status).toBe(200);
  return response.json<Account>();
}

/** Creates a system account and funded user accounts; returns their ids. */
async function openAccounts(
  count: number,
  funding: number,
): Promise<{ bank: string; users: string[] }> {
  const bank = uniqueOnShard("bank", HOME_SHARD);
  await (await createAccount(bank, "system")).body?.cancel();
  const users: string[] = [];
  for (let index = 0; index < count; index++) {
    const user = uniqueOnShard("user", HOME_SHARD);
    users.push(user);
    await (await createAccount(user)).body?.cancel();
    const funded = await postTransfer(`fund-${user}`, bank, user, funding);
    expect(funded.status).toBe(201);
    await funded.body?.cancel();
  }
  return { bank, users };
}

async function errorCode(response: Response): Promise<string> {
  return (await response.json<ErrorBody>()).error;
}

describe("accounts over HTTP", () => {
  it("creates an account (201), then reports it as existing (200)", async () => {
    const accountId = unique("acct");
    const created = await createAccount(accountId);
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({
      accountId,
      kind: "user",
      balance: 0,
      version: 0,
      // The client whose token opened it: API_TOKEN's is "default".
      createdBy: "default",
    });
    const retried = await createAccount(accountId);
    expect(retried.status).toBe(200);
    await retried.body?.cancel();
  });

  it("creates a user account when the request has no body", async () => {
    const accountId = unique("acct");
    const response = await call(`/ledger/accounts/${accountId}`, {
      method: "PUT",
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ kind: "user" });
  });

  it("answers 409 when the account exists with another kind", async () => {
    const accountId = unique("acct");
    await (await createAccount(accountId, "system")).body?.cancel();
    const response = await createAccount(accountId, "user");
    expect(response.status).toBe(409);
    expect(await errorCode(response)).toBe("account_conflict");
  });

  it("answers 404 for a missing account", async () => {
    const response = await call(`/ledger/accounts/${unique("ghost")}`);
    expect(response.status).toBe(404);
    expect(await errorCode(response)).toBe("account_not_found");
  });

  it.each([
    ["an unknown kind", JSON.stringify({ kind: "admin" })],
    ["malformed JSON", "{not json"],
    ["a JSON array", "[]"],
    ["a JSON string", '"user"'],
  ])("answers 400 for %s", async (_label, body) => {
    const response = await call(`/ledger/accounts/${unique("acct")}`, {
      method: "PUT",
      body,
    });
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("invalid_request");
  });

  it("answers 400 for a malformed account id", async () => {
    const response = await call("/ledger/accounts/bad%20id");
    expect(response.status).toBe(400);
    await response.body?.cancel();
  });

  it("answers 413 for an oversized JSON body", async () => {
    const response = await call(`/ledger/accounts/${unique("acct")}`, {
      method: "PUT",
      body: JSON.stringify({ kind: "user", padding: "x".repeat(5_000) }),
    });
    expect(response.status).toBe(413);
    await response.body?.cancel();
  });

  it("answers 405 for unsupported methods", async () => {
    const account = await call(`/ledger/accounts/${unique("acct")}`, {
      method: "DELETE",
    });
    expect(account.status).toBe(405);
    expect(account.headers.get("allow")).toBe("GET, PUT, HEAD");
    await account.body?.cancel();

    const transfers = await call("/ledger/transfers");
    expect(transfers.status).toBe(405);
    expect(transfers.headers.get("allow")).toBe("POST");
    await transfers.body?.cancel();
  });
});

describe("transfers over HTTP", () => {
  it("commits a transfer (201) and exposes it by id", async () => {
    const { users } = await openAccounts(2, 1_000);
    const [alice, bob] = users as [string, string];
    const transferId = unique("pay");

    const response = await postTransfer(transferId, alice, bob, 400);
    expect(response.status).toBe(201);
    expect(response.headers.get("idempotent-replayed")).toBeNull();
    const transfer = await response.json<Transfer>();
    expect(transfer).toMatchObject({
      transferId,
      fromAccount: alice,
      toAccount: bob,
      amount: 400,
    });

    expect((await readAccount(alice)).balance).toBe(600);
    expect((await readAccount(bob)).balance).toBe(1_400);
  });

  it("replays a retried request (200) without moving money again", async () => {
    const { users } = await openAccounts(2, 1_000);
    const [alice, bob] = users as [string, string];
    const transferId = unique("pay");

    const first = await postTransfer(transferId, alice, bob, 400);
    const firstBody = await first.json();
    const retry = await postTransfer(transferId, alice, bob, 400);
    expect(retry.status).toBe(200);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(await retry.json()).toEqual(firstBody);
    expect((await readAccount(alice)).balance).toBe(600);
  });

  it("answers 409 when an idempotency key is reused for another transfer", async () => {
    const { users } = await openAccounts(2, 1_000);
    const [alice, bob] = users as [string, string];
    const transferId = unique("pay");
    await (await postTransfer(transferId, alice, bob, 400)).body?.cancel();
    const reused = await postTransfer(transferId, alice, bob, 401);
    expect(reused.status).toBe(409);
    expect(await errorCode(reused)).toBe("idempotency_conflict");
  });

  it("answers 422 for insufficient funds and changes nothing", async () => {
    const { users } = await openAccounts(2, 100);
    const [alice, bob] = users as [string, string];
    const response = await postTransfer(unique("pay"), alice, bob, 101);
    expect(response.status).toBe(422);
    expect(await errorCode(response)).toBe("insufficient_funds");
    expect((await readAccount(alice)).balance).toBe(100);
  });

  it("answers 404 when an account does not exist", async () => {
    const { users } = await openAccounts(1, 100);
    const [alice] = users as [string];
    const ghost = uniqueOnShard("ghost", HOME_SHARD);
    const response = await postTransfer(unique("pay"), alice, ghost, 1);
    expect(response.status).toBe(404);
    expect(await errorCode(response)).toBe("account_not_found");
  });

  it("commits a transfer between accounts on different shards", async () => {
    const { users } = await openAccounts(1, 100);
    const [alice] = users as [string];
    const elsewhere = uniqueOnShard("user", "shard-2");
    await (await createAccount(elsewhere)).body?.cancel();
    const response = await postTransfer(unique("pay"), alice, elsewhere, 10);
    expect(response.status).toBe(201);
    await response.body?.cancel();
    expect((await readAccount(alice)).balance).toBe(90);
    expect((await readAccount(elsewhere)).balance).toBe(10);
  });

  it("no longer exposes transfers by id", async () => {
    const response = await call(`/ledger/transfers/${unique("ghost")}`);
    expect(response.status).toBe(404);
    expect(await errorCode(response)).toBe("not_found");
  });

  it("requires the Idempotency-Key header", async () => {
    const response = await callJson("POST", "/ledger/transfers", {
      fromAccount: "a",
      toAccount: "b",
      amount: 1,
    });
    expect(response.status).toBe(400);
    expect((await response.json<ErrorBody>()).reason).toContain(
      "Idempotency-Key",
    );
  });

  it.each([
    ["a fractional amount", 10.5],
    ["an amount sent as a string", "10"],
    ["a negative amount", -10],
    ["a missing amount", undefined],
  ])("answers 400 for %s", async (_label, amount) => {
    const response = await postTransfer(unique("pay"), "a", "b", amount);
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("invalid_request");
  });

  it("answers 400 for a malformed idempotency key", async () => {
    const response = await postTransfer("has spaces", "a", "b", 1);
    expect(response.status).toBe(400);
    await response.body?.cancel();
  });
});

describe("entries over HTTP", () => {
  it("pages through an account's history", async () => {
    const { users } = await openAccounts(2, 1_000);
    const [alice, bob] = users as [string, string];
    for (let index = 0; index < 4; index++) {
      await (await postTransfer(unique("pay"), alice, bob, 10)).body?.cancel();
    }

    const amounts: number[] = [];
    let after: number | null = 0;
    while (after !== null) {
      const response: Response = await call(
        `/ledger/accounts/${alice}/entries?after=${after}&limit=2`,
      );
      expect(response.status).toBe(200);
      const page: EntryPage = await response.json<EntryPage>();
      expect(page.entries.length).toBeLessThanOrEqual(2);
      amounts.push(...page.entries.map((entry) => entry.amount));
      after = page.nextAfter;
    }
    expect(amounts).toEqual([1_000, -10, -10, -10, -10]);
  });

  it.each(["limit=0", "limit=201", "limit=abc", "after=-1", "after=1.5"])(
    "answers 400 for ?%s",
    async (query) => {
      const { users } = await openAccounts(1, 1);
      const response = await call(
        `/ledger/accounts/${users[0]}/entries?${query}`,
      );
      expect(response.status).toBe(400);
      await response.body?.cancel();
    },
  );
});

/**
 * The ledger acceptance test, end to end through the Worker: concurrent
 * transfers, duplicated (retried) requests and evictions, with the total
 * amount of money checked after every round.
 */
describe("invariant through the Worker", () => {
  const USER_COUNT = 5;
  const FUNDING = 500;
  const ROUNDS = 4;
  const TRANSFERS_PER_ROUND = 40;

  it("keeps total money constant under concurrency, retries and eviction", async () => {
    const { bank, users } = await openAccounts(USER_COUNT, FUNDING);
    const random = seededRandom(7);
    // Safe: the index is always below users.length.
    const pick = (): string =>
      users[Math.floor(random() * users.length)] as string;
    const shard = env.SHARD.getByName(HOME_SHARD);
    const expected = new Map(users.map((user) => [user, FUNDING]));
    const statusCounts = new Map<number, number>();

    for (let round = 0; round < ROUNDS; round++) {
      const sends: {
        id: string;
        from: string;
        to: string;
        amount: number;
      }[] = [];
      for (let index = 0; index < TRANSFERS_PER_ROUND; index++) {
        const from = pick();
        let to = pick();
        while (to === from) {
          to = pick();
        }
        const send = {
          id: unique("inv"),
          from,
          to,
          amount: 1 + Math.floor(random() * 400),
        };
        // Every third transfer is sent twice, as a client retry would.
        sends.push(send, ...(index % 3 === 0 ? [send] : []));
      }

      const responses = await Promise.all(
        sends.map((send) =>
          postTransfer(send.id, send.from, send.to, send.amount),
        ),
      );

      const applied = new Set<string>();
      for (const [index, response] of responses.entries()) {
        // Safe: responses and sends have the same length.
        const send = sends[index] as (typeof sends)[number];
        statusCounts.set(
          response.status,
          (statusCounts.get(response.status) ?? 0) + 1,
        );
        await response.body?.cancel();
        expect([200, 201, 422]).toContain(response.status);
        if (response.status === 422 || applied.has(send.id)) {
          continue;
        }
        applied.add(send.id);
        expected.set(send.from, (expected.get(send.from) ?? 0) - send.amount);
        expected.set(send.to, (expected.get(send.to) ?? 0) + send.amount);
      }

      await evictDurableObject(shard);
      const audits = await auditAllShards();
      expect(audits.every((audit) => audit.consistent)).toBe(true);
      // The global invariant: all balances on all shards sum to zero.
      expect(audits.reduce((sum, audit) => sum + audit.balanceSum, 0)).toBe(0);
    }

    // All three outcomes must have occurred for the test to mean anything.
    for (const status of [200, 201, 422]) {
      expect(statusCounts.get(status) ?? 0).toBeGreaterThan(0);
    }

    let total = 0;
    for (const user of users) {
      const account = await readAccount(user);
      expect(account.balance).toBe(expected.get(user));
      expect(account.balance).toBeGreaterThanOrEqual(0);
      total += account.balance;
    }
    expect(total).toBe(USER_COUNT * FUNDING);
    expect((await readAccount(bank)).balance).toBe(-USER_COUNT * FUNDING);
  });
});
