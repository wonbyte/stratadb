import { beforeEach, describe, expect, it } from "vitest";
import type { ClusterAudit } from "../../src/operator/audit";
import type { Account } from "../../src/ledger/ledger";
import { slotOf } from "../../src/slots/partition";
import { INITIAL_SHARD_COUNT } from "../../src/cluster/shard-map";
import {
  chaoticWorker,
  newChaosStats,
  withClientRetries,
  type ChaosRates,
} from "../support/chaos";
import {
  directory,
  evictEverything,
  finishRebalance,
  planRebalance,
  resetCluster,
  shardStub,
} from "../support/cluster";
import {
  call,
  callJson,
  initialOwner,
  seededRandom,
  unique,
  uniqueOnShard,
} from "../support/helpers";
import {
  HistoryRecorder,
  isLinearizable,
  type Operation,
} from "../support/linearizability";
import { runInDurableObject } from "cloudflare:test";
import type { Shard } from "../../src/shard/shard";

beforeEach(resetCluster);

/** Faults on roughly a third of all calls, of every kind. */
const HEAVY_CHAOS: ChaosRates = {
  dropRequest: 0.1,
  dropResponse: 0.1,
  duplicate: 0.1,
  overloaded: 0.05,
};

async function audit(deep = true): Promise<ClusterAudit> {
  const response = await call(`/admin/audit?deep=${deep}`);
  expect(response.status).toBe(200);
  return response.json<ClusterAudit>();
}

async function balanceOf(accountId: string): Promise<number> {
  const response = await call(`/ledger/accounts/${accountId}`);
  expect(response.status).toBe(200);
  return (await response.json<Account>()).balance;
}

describe("invariant checker", () => {
  it("passes on a fresh cluster", async () => {
    await directory().getMap();
    const report = await audit();
    expect(report).toMatchObject({
      mapVersion: 1,
      movesInProgress: 0,
      balanceSum: 0,
      pendingHolds: 0,
      doublyOwnedSlots: [],
      misplacedSlots: [],
      unpairedTransfers: [],
      truncated: false,
      consistent: true,
    });
    expect(report.shards).toHaveLength(INITIAL_SHARD_COUNT);
    expect(report.shards.every((shard) => shard.slots.owned === 64)).toBe(true);
  });

  it("skips the transfer pairing check unless asked for it", async () => {
    await directory().getMap();
    expect((await audit(false)).unpairedTransfers).toBeNull();
  });

  it("passes during and after a rebalance", async () => {
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    await directory().stepMoves();
    const during = await audit();
    expect(during.movesInProgress).toBeGreaterThan(0);
    // A slot in mid-move has no owner for a moment; that is not a fault.
    expect(during.consistent).toBe(true);
    await finishRebalance();
    const after = await audit();
    expect(after).toMatchObject({ movesInProgress: 0, consistent: true });
    expect(after.shards).toHaveLength(INITIAL_SHARD_COUNT + 1);
  });

  it("ignores the copies a slot move leaves on shards that are not authoritative", async () => {
    const bank = uniqueOnShard("bank", "shard-0");
    const user = uniqueOnShard("user", "shard-1");
    for (const [id, kind] of [
      [bank, "system"],
      [user, "user"],
    ] as const) {
      await (
        await callJson("PUT", `/ledger/accounts/${id}`, { kind })
      ).body?.cancel();
    }
    const transfer = await call("/ledger/transfers", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": unique("t"),
      },
      body: JSON.stringify({ fromAccount: bank, toAccount: user, amount: 700 }),
    });
    expect(transfer.status).toBe(201);
    await transfer.body?.cancel();

    type Rows = { accounts: unknown[][]; entries: unknown[][]; slot: number };
    const rowsOf = (shard: string, id: string) =>
      runInDurableObject(shardStub(shard), (_i: Shard, state): Rows => {
        const sql = state.storage.sql;
        return {
          accounts: [
            ...sql
              .exec("SELECT * FROM accounts WHERE account_id = ?", id)
              .raw(),
          ],
          entries: [
            ...sql.exec("SELECT * FROM entries WHERE account_id = ?", id).raw(),
          ],
          slot: sql
            .exec<{ slot: number }>(
              "SELECT slot FROM accounts WHERE account_id = ?",
              id,
            )
            .one().slot,
        };
      });
    const place = (
      shard: string,
      rows: Rows,
      state: "importing" | "released",
      withEntries: boolean,
    ) =>
      runInDurableObject(shardStub(shard), (_i: Shard, durable) => {
        const sql = durable.storage.sql;
        sql.exec(
          "INSERT OR REPLACE INTO slots (slot, state, map_version) VALUES (?, ?, 1)",
          rows.slot,
          state,
        );
        for (const row of rows.accounts) {
          sql.exec(
            `INSERT INTO accounts VALUES (${row.map(() => "?").join(", ")})`,
            ...row,
          );
        }
        if (withEntries) {
          for (const row of rows.entries) {
            sql.exec(
              `INSERT INTO entries VALUES (${row.map(() => "?").join(", ")})`,
              ...row,
            );
          }
        }
      });
    // A move's target that has copied the account but not yet its entries,
    // and a source's leftovers that cleanup has not deleted yet.
    await place("shard-2", await rowsOf("shard-1", user), "importing", false);
    await place("shard-3", await rowsOf("shard-0", bank), "released", true);

    const report = await audit();
    expect(report).toMatchObject({
      balanceSum: 0,
      unpairedTransfers: [],
      consistent: true,
    });
  });

  it("detects money created out of nothing", async () => {
    const account = uniqueOnShard("acct", "shard-0");
    await (
      await callJson("PUT", `/ledger/accounts/${account}`, {})
    ).body?.cancel();
    await runInDurableObject(shardStub("shard-0"), (_i: Shard, state) => {
      state.storage.sql.exec("UPDATE accounts SET balance = 500");
    });
    const report = await audit();
    expect(report.balanceSum).toBe(500);
    expect(report.consistent).toBe(false);
  });

  it("detects a transfer with only one leg", async () => {
    const bank = uniqueOnShard("bank", "shard-0");
    const user = uniqueOnShard("user", "shard-1");
    await (
      await callJson("PUT", `/ledger/accounts/${bank}`, { kind: "system" })
    ).body?.cancel();
    await (
      await callJson("PUT", `/ledger/accounts/${user}`, {})
    ).body?.cancel();
    const transferId = unique("pay");
    await (
      await callJson(
        "POST",
        "/ledger/transfers",
        { fromAccount: bank, toAccount: user, amount: 10 },
        { "idempotency-key": transferId },
      )
    ).body?.cancel();
    expect((await audit()).consistent).toBe(true);

    // Remove the credit leg behind the system's back (and fix the balance,
    // so only the pairing check can notice).
    await runInDurableObject(shardStub("shard-1"), (_i: Shard, state) => {
      state.storage.sql.exec("DELETE FROM entries");
      state.storage.sql.exec("UPDATE accounts SET balance = 0, version = 0");
    });
    const report = await audit();
    expect(report.unpairedTransfers).toEqual([transferId]);
    expect(report.consistent).toBe(false);
  });

  it("does not flag one transfer id used on two unrelated pairs of accounts", async () => {
    // A transfer id is unique per account, so the same id may name two
    // separate transfers between different accounts. Grouping legs by id
    // alone would report both as broken.
    const home = "shard-2";
    const [bank1, bank2, a, b] = ["bank1", "bank2", "a", "b"].map((name) =>
      uniqueOnShard(name, home),
    ) as [string, string, string, string];
    for (const bank of [bank1, bank2]) {
      await (
        await callJson("PUT", `/ledger/accounts/${bank}`, { kind: "system" })
      ).body?.cancel();
    }
    for (const account of [a, b]) {
      await (
        await callJson("PUT", `/ledger/accounts/${account}`, {})
      ).body?.cancel();
    }
    const id = unique("shared-id");
    for (const [from, to] of [
      [bank1, a],
      [bank2, b],
    ] as const) {
      const response = await callJson(
        "POST",
        "/ledger/transfers",
        { fromAccount: from, toAccount: to, amount: 5 },
        { "idempotency-key": id },
      );
      expect(response.status).toBe(201);
      await response.body?.cancel();
    }
    const report = await audit();
    expect(report.unpairedTransfers).toEqual([]);
    expect(report.consistent).toBe(true);
  });

  it("detects a slot owned by two shards, and one owned by the wrong shard", async () => {
    await directory().getMap();
    // Slot 0 belongs to shard-0. Make shard-1 claim it as well.
    await runInDurableObject(shardStub("shard-1"), (_i: Shard, state) => {
      state.storage.sql.exec(
        "INSERT INTO slots (slot, state, map_version) VALUES (0, 'owned', 1)",
      );
    });
    // And make shard-2 forget slot 2, which the map says it owns.
    await runInDurableObject(shardStub("shard-2"), (_i: Shard, state) => {
      state.storage.sql.exec("DELETE FROM slots WHERE slot = 2");
    });
    const report = await audit(false);
    expect(report.doublyOwnedSlots).toEqual([0]);
    expect(report.misplacedSlots).toEqual([2]);
    expect(report.consistent).toBe(false);
  });
});

describe("fault injection: ledger", () => {
  it("applies every transfer exactly once despite drops, duplicates and overload", async () => {
    const random = seededRandom(1010);
    const stats = newChaosStats();
    const chaos = chaoticWorker(HEAVY_CHAOS, random, stats);
    const FUNDING = 200;

    // Set up without faults: a bank and two users on each shard.
    const bank = uniqueOnShard("bank", "shard-0");
    await (
      await callJson("PUT", `/ledger/accounts/${bank}`, { kind: "system" })
    ).body?.cancel();
    const users: string[] = [];
    for (let shard = 0; shard < INITIAL_SHARD_COUNT; shard++) {
      for (let index = 0; index < 2; index++) {
        const user = uniqueOnShard("user", `shard-${shard}`);
        users.push(user);
        await (
          await callJson("PUT", `/ledger/accounts/${user}`, {})
        ).body?.cancel();
        const funded = await callJson(
          "POST",
          "/ledger/transfers",
          { fromAccount: bank, toAccount: user, amount: FUNDING },
          { "idempotency-key": `fund-${user}` },
        );
        expect(funded.status).toBe(201);
        await funded.body?.cancel();
      }
    }

    interface Send {
      id: string;
      from: string;
      to: string;
      amount: number;
    }
    // Safe: the index is always below users.length.
    const pick = (): string =>
      users[Math.floor(random() * users.length)] as string;
    const send = (transfer: Send, via: typeof chaos): Promise<Response> =>
      via("/ledger/transfers", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": transfer.id,
        },
        body: JSON.stringify({
          fromAccount: transfer.from,
          toAccount: transfer.to,
          amount: transfer.amount,
        }),
      });

    const expected = new Map(users.map((user) => [user, FUNDING]));
    const unknown: Send[] = [];
    let answeredUnderChaos = 0;
    let committed = 0;
    let refused = 0;
    let crossShard = 0;

    const settle = (transfer: Send, status: number): void => {
      expect([200, 201, 422]).toContain(status);
      if (status === 422) {
        refused += 1;
        return;
      }
      committed += 1;
      expected.set(
        transfer.from,
        (expected.get(transfer.from) ?? 0) - transfer.amount,
      );
      expected.set(
        transfer.to,
        (expected.get(transfer.to) ?? 0) + transfer.amount,
      );
    };

    for (let round = 0; round < 4; round++) {
      const transfers: Send[] = Array.from({ length: 25 }, () => {
        const from = pick();
        let to = pick();
        while (to === from) {
          to = pick();
        }
        if (initialOwner(from) !== initialOwner(to)) {
          crossShard += 1;
        }
        return {
          id: unique("chaos"),
          from,
          to,
          amount: 1 + Math.floor(random() * 150),
        };
      });
      const responses = await Promise.all(
        transfers.map((transfer) =>
          withClientRetries(() => send(transfer, chaos)),
        ),
      );
      for (const [index, response] of responses.entries()) {
        // Safe: responses and transfers have the same length.
        const transfer = transfers[index] as Send;
        if (response === null) {
          unknown.push(transfer);
        } else {
          answeredUnderChaos += 1;
          await response.body?.cancel();
          settle(transfer, response.status);
        }
      }
      // Everything in memory is lost between rounds as well.
      await evictEverything();
    }

    // The faults stop. A client that never got an answer asks again with
    // the same key and now learns what happened.
    for (const transfer of unknown) {
      const response = await send(transfer, call);
      await response.body?.cancel();
      settle(transfer, response.status);
    }

    // Most requests must have been answered WHILE faults were being
    // injected: the test is about surviving them, not about the clean-up.
    expect(answeredUnderChaos).toBeGreaterThan(90);
    expect(stats.delivered).toBeGreaterThanOrEqual(answeredUnderChaos);

    // The chaos must actually have bitten, in every way.
    expect(stats.droppedRequests).toBeGreaterThan(5);
    expect(stats.droppedResponses).toBeGreaterThan(5);
    expect(stats.duplicates).toBeGreaterThan(5);
    expect(stats.overloaded).toBeGreaterThan(2);
    expect(committed).toBeGreaterThan(30);
    expect(refused).toBeGreaterThan(0);
    expect(crossShard).toBeGreaterThan(30);

    // Every acknowledged transfer is in the balances exactly once...
    for (const user of users) {
      expect(await balanceOf(user), user).toBe(expected.get(user));
    }
    // ...and the cluster as a whole is intact.
    const report = await audit();
    expect(report).toMatchObject({
      balanceSum: 0,
      pendingHolds: 0,
      unpairedTransfers: [],
      consistent: true,
    });
  }, 120_000);
});

describe("fault injection: key-value", () => {
  it("counts every conditional increment exactly once", async () => {
    const random = seededRandom(2020);
    const stats = newChaosStats();
    const chaos = chaoticWorker(HEAVY_CHAOS, random, stats);
    const key = unique("counter");
    const path = `/kv/${key}`;
    await (await call(path, { method: "PUT", body: "0" })).body?.cancel();

    /**
     * One increment: read, add one, write back if unchanged. The write
     * carries an idempotency key, so repeating it after a lost reply cannot
     * be mistaken for a conflict with itself. Returns how many attempts it
     * took.
     */
    async function increment(): Promise<number> {
      for (let attempt = 1; ; attempt++) {
        const read = await withClientRetries(() => chaos(path));
        if (read === null) {
          continue;
        }
        const etag = read.headers.get("etag") as string;
        const next = String(Number(await read.text()) + 1);
        const idempotencyKey = unique("inc");
        const write = await withClientRetries(() =>
          chaos(path, {
            method: "PUT",
            body: next,
            headers: { "if-match": etag, "idempotency-key": idempotencyKey },
          }),
        );
        if (write === null) {
          // Unknown outcome: ask once more, without faults, with the same
          // key. The stored result settles it.
          const settled = await call(path, {
            method: "PUT",
            body: next,
            headers: { "if-match": etag, "idempotency-key": idempotencyKey },
          });
          await settled.body?.cancel();
          if (settled.status === 200) {
            return attempt;
          }
          expect(settled.status).toBe(412);
          continue;
        }
        await write.body?.cancel();
        if (write.status === 200) {
          return attempt;
        }
        expect(write.status).toBe(412);
      }
    }

    const CLIENTS = 6;
    const INCREMENTS_EACH = 5;
    const attempts = await Promise.all(
      Array.from({ length: CLIENTS }, async () => {
        let total = 0;
        for (let index = 0; index < INCREMENTS_EACH; index++) {
          total += await increment();
        }
        return total;
      }),
    );

    expect(stats.droppedResponses).toBeGreaterThan(3);
    expect(stats.delivered).toBeGreaterThan(60);
    // Clients really did collide and retry.
    expect(attempts.reduce((sum, count) => sum + count, 0)).toBeGreaterThan(
      CLIENTS * INCREMENTS_EACH,
    );
    // Not one increment lost, not one counted twice.
    expect(await (await call(path)).text()).toBe(
      String(CLIENTS * INCREMENTS_EACH),
    );
  }, 120_000);

  it("replays a conditional write that is retried with its idempotency key", async () => {
    const key = unique("k");
    const path = `/kv/${key}`;
    const created = await call(path, { method: "PUT", body: "one" });
    const etag = created.headers.get("etag") as string;
    await created.body?.cancel();

    const write = (): Promise<Response> =>
      call(path, {
        method: "PUT",
        body: "two",
        headers: { "if-match": etag, "idempotency-key": "retry-me" },
      });
    const first = await write();
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    // The reply was "lost"; the client sends the very same request again.
    const retry = await write();
    expect(retry.status).toBe(200);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(await retry.json()).toEqual(firstBody);

    // The same key for a different write is refused.
    const reused = await call(path, {
      method: "PUT",
      body: "three",
      headers: { "if-match": etag, "idempotency-key": "retry-me" },
    });
    expect(reused.status).toBe(409);
    await reused.body?.cancel();
    expect(await (await call(path)).text()).toBe("two");
  });
});

describe("linearizability of confirmed reads", () => {
  /** Runs concurrent readers and writers on one key and records history. */
  async function runClients(
    send: (path: string, init?: RequestInit) => Promise<Response>,
    random: () => number,
    options: { evict: boolean },
  ): Promise<Operation[]> {
    const recorder = new HistoryRecorder();
    const path = `/kv/${unique("register")}`;
    let valueCounter = 0;

    async function client(operations: number): Promise<void> {
      for (let index = 0; index < operations; index++) {
        const roll = random();
        const invokedAt = recorder.tick();
        if (roll < 0.45) {
          valueCounter += 1;
          const value = `v${valueCounter}`;
          const response = await send(path, { method: "PUT", body: value });
          await response.body?.cancel();
          recorder.record({
            kind: "write",
            value,
            invokedAt,
            // A 5xx leaves the outcome unknown: an open operation.
            returnedAt: response.status < 500 ? recorder.tick() : null,
          });
        } else if (roll < 0.55) {
          const response = await send(path, { method: "DELETE" });
          await response.body?.cancel();
          recorder.record({
            kind: "write",
            value: null,
            invokedAt,
            returnedAt: response.status < 500 ? recorder.tick() : null,
          });
        } else {
          const response = await send(path);
          const body = await response.text();
          if (response.status < 500) {
            recorder.record({
              kind: "read",
              value: response.status === 404 ? null : body,
              invokedAt,
              returnedAt: recorder.tick(),
            });
          }
        }
        if (options.evict && random() < 0.15) {
          await evictEverything();
        }
      }
    }

    await Promise.all(Array.from({ length: 4 }, () => client(6)));
    return recorder.operations;
  }

  it("holds for concurrent clients, with the cache on and evictions", async () => {
    for (const seed of [1, 2, 3]) {
      const history = await runClients(call, seededRandom(seed), {
        evict: true,
      });
      expect(history.filter((op) => op.kind === "read").length).toBeGreaterThan(
        3,
      );
      expect(isLinearizable(history), `seed ${seed}`).toBe(true);
    }
  });

  it("holds under injected faults, treating unanswered writes as open", async () => {
    const stats = newChaosStats();
    for (const seed of [4, 5, 6]) {
      const random = seededRandom(seed);
      const chaos = chaoticWorker(HEAVY_CHAOS, random, stats);
      const history = await runClients(chaos, random, { evict: false });
      expect(isLinearizable(history), `seed ${seed}`).toBe(true);
    }
    expect(stats.droppedResponses + stats.duplicates).toBeGreaterThan(5);
    // Faults were survived, not just suffered: most calls got through.
    expect(stats.delivered).toBeGreaterThan(40);
  });

  it("does NOT hold for stale-tolerant reads, and the checker shows it", async () => {
    // The trade a client makes with max-stale, demonstrated: this history
    // is exactly what the default read path never produces.
    const recorder = new HistoryRecorder();
    const path = `/kv/${unique("register")}`;
    const write = async (value: string): Promise<void> => {
      const invokedAt = recorder.tick();
      await (await call(path, { method: "PUT", body: value })).body?.cancel();
      recorder.record({
        kind: "write",
        value,
        invokedAt,
        returnedAt: recorder.tick(),
      });
    };
    const read = async (headers: Record<string, string>): Promise<void> => {
      const invokedAt = recorder.tick();
      const value = await (await call(path, { headers })).text();
      recorder.record({
        kind: "read",
        value,
        invokedAt,
        returnedAt: recorder.tick(),
      });
    };

    await write("old");
    await read({});
    await write("new");
    await read({ "cache-control": "max-stale=30" });

    expect(recorder.operations.at(-1)?.value).toBe("old");
    expect(isLinearizable(recorder.operations)).toBe(false);
  });
});

describe("invariant checker over large sums", () => {
  it("adds per-shard sums exactly, beyond 2^53", async () => {
    await directory().getMap();
    // One unpaired leg on each of two shards. Each shard is consistent on
    // its own; together they create 1 unit of money. As numbers, the two
    // sums cancel out to 0.
    const legs: [string, string, bigint][] = [
      [
        uniqueOnShard("big-credit", "shard-0"),
        "shard-0",
        12_000_000_000_000_001n,
      ],
      [
        uniqueOnShard("big-debit", "shard-1"),
        "shard-1",
        -12_000_000_000_000_000n,
      ],
    ];
    const transferId = unique("big");
    for (const [account, shard, amount] of legs) {
      await runInDurableObject(shardStub(shard), (_instance: Shard, state) => {
        const slot = slotOf(account);
        state.storage.sql.exec(
          `INSERT INTO accounts (account_id, slot, kind, balance, version)
           VALUES (?, ?, 'system', ${amount}, 1)`,
          account,
          slot,
        );
        state.storage.sql.exec(
          `INSERT INTO entries (account_id, version, slot, transfer_id,
                                counterparty, amount, balance_after)
           VALUES (?, 1, ?, ?, 'elsewhere', ${amount}, ${amount})`,
          account,
          slot,
          transferId,
        );
      });
    }
    const report = await audit(false);
    expect(report.shards.every((shard) => shard.ledger.consistent)).toBe(true);
    expect(report.exactBalanceSum).toBe("1");
    expect(report.balanceSum).toBe(1);
    expect(report.consistent).toBe(false);
  });
});
