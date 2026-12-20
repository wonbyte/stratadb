import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { CLIENT_KEY_RETENTION_MS } from "../../src/kv/kv";
import {
  COORDINATOR_POOL_SIZE,
  coordinatorFor,
  KV_TXN_RETENTION_MS,
  coordinatorName,
  MAX_PREPARE_RECOVERY_ATTEMPTS,
  type Coordinator,
  type TxnRecord,
} from "../../src/coordinator/coordinator";
import type { TransferLeg } from "../../src/ledger/holds";
import type { Account, TransferRequest } from "../../src/ledger/ledger";
import { slotOf } from "../../src/slots/partition";
import type { Shard } from "../../src/shard/shard";
import { INITIAL_SHARD_COUNT, ownerOfSlot } from "../../src/cluster/shard-map";
import {
  auditAll,
  directory,
  evictEverything,
  evictIfRunning,
  finishRebalance,
  freezeFirstMove,
  planRebalance,
  resetCluster,
  shardStub,
  status,
} from "../support/cluster";
import {
  call,
  callJson,
  initialOwner,
  seededRandom,
  unique,
  uniqueOnShard,
  type ErrorBody,
} from "../support/helpers";
import { runtimeNow } from "../support/clock";

beforeEach(resetCluster);

const REQUEST_ID = "test-request";
const FUNDING = 100;

function coordinatorStub(transferId: string): DurableObjectStub<Coordinator> {
  return coordinatorFor(env, transferId);
}

/**
 * Runs the alarm of the coordinator that owns `transferId`, with that
 * transaction due now. One alarm serves every transaction of a pooled
 * coordinator and only takes those whose time has come.
 */
async function fireCoordinatorAlarm(transferId: string): Promise<boolean> {
  const stub = coordinatorStub(transferId);
  await runInDurableObject(stub, (_instance: Coordinator, state) => {
    state.storage.sql.exec(
      "UPDATE txns SET due_at = 0 WHERE transfer_id = ?",
      transferId,
    );
  });
  return runDurableObjectAlarm(stub);
}

function ownerStub(accountId: string): DurableObjectStub<Shard> {
  return shardStub(initialOwner(accountId));
}

function postTransfer(transfer: TransferRequest): Promise<Response> {
  const { transferId, fromAccount, toAccount, amount } = transfer;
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

async function balanceOf(accountId: string): Promise<number> {
  return (await readAccount(accountId)).balance;
}

/** The accounts every test starts with, each on a different shard. */
interface Fixture {
  readonly bank: string;
  readonly alice: string;
  readonly bob: string;
}

/**
 * Creates a system account and two user accounts on three different
 * shards, and funds alice (through a cross-shard transfer of its own).
 */
async function openAccounts(): Promise<Fixture> {
  const fixture: Fixture = {
    bank: uniqueOnShard("bank", "shard-2"),
    alice: uniqueOnShard("alice", "shard-0"),
    bob: uniqueOnShard("bob", "shard-1"),
  };
  await (
    await callJson("PUT", `/ledger/accounts/${fixture.bank}`, {
      kind: "system",
    })
  ).body?.cancel();
  for (const user of [fixture.alice, fixture.bob]) {
    await (
      await callJson("PUT", `/ledger/accounts/${user}`, {})
    ).body?.cancel();
  }
  const funded = await postTransfer({
    transferId: unique("fund"),
    fromAccount: fixture.bank,
    toAccount: fixture.alice,
    amount: FUNDING,
  });
  expect(funded.status).toBe(201);
  await funded.body?.cancel();
  return fixture;
}

/**
 * The attempt each recorded transaction is on, as `begin` numbered it.
 * Attempt numbers are time-based, so a test cannot assume 1.
 */
const recordedAttempts = new Map<string, number>();

function legsOf(transfer: TransferRequest): {
  debit: TransferLeg;
  credit: TransferLeg;
} {
  const { transferId, fromAccount, toAccount, amount } = transfer;
  const attempt = recordedAttempts.get(transferId) ?? 1;
  return {
    debit: {
      transferId,
      accountId: fromAccount,
      counterparty: toAccount,
      amount: -amount,
      attempt,
    },
    credit: {
      transferId,
      accountId: toAccount,
      counterparty: fromAccount,
      amount,
      attempt,
    },
  };
}

/**
 * Leaves a coordinator exactly as a crash right after its first durable
 * step would: the transaction is recorded and the recovery alarm is armed,
 * but no message has been sent. (`run` does these two things atomically
 * before anything else.)
 */
async function recordOnly(transfer: TransferRequest): Promise<void> {
  const ONE_HOUR_MS = 3_600_000;
  await runInDurableObject(
    coordinatorStub(transfer.transferId),
    async (instance: Coordinator, state) => {
      const { attempt } = instance.begin(transfer, REQUEST_ID);
      recordedAttempts.set(transfer.transferId, attempt);
      await state.storage.setAlarm(runtimeNow() + ONE_HOUR_MS);
    },
  );
}

async function txnOf(transferId: string): Promise<TxnRecord | null> {
  return coordinatorStub(transferId).status(transferId);
}

/** Asserts the cluster-wide invariants that must hold when nothing is in flight. */
async function expectQuiescentAndBalanced(): Promise<void> {
  const audits = await auditAll();
  expect(audits.every((audit) => audit.consistent)).toBe(true);
  expect(audits.reduce((sum, audit) => sum + audit.balanceSum, 0)).toBe(0);
  expect(audits.reduce((sum, audit) => sum + audit.pendingHolds, 0)).toBe(0);
}

async function pendingHolds(): Promise<number> {
  return (await auditAll()).reduce((sum, audit) => sum + audit.pendingHolds, 0);
}

describe("a multi-slot commit's record", () => {
  it("outlives the shards' records of its parts, by more than clocks differ", () => {
    // Purged first, a retry at the boundary would begin again while one
    // shard still remembered its part and another had forgotten.
    expect(
      KV_TXN_RETENTION_MS - CLIENT_KEY_RETENTION_MS,
    ).toBeGreaterThanOrEqual(60_000);
  });
});

describe("cross-shard transfer", () => {
  it("commits, leaving an entry in each account and no holds", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("pay"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    };
    const response = await postTransfer(transfer);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(transfer);

    expect(await readAccount(alice)).toMatchObject({ balance: 60, version: 2 });
    expect(await readAccount(bob)).toMatchObject({ balance: 40, version: 1 });
    expect((await txnOf(transfer.transferId))?.state).toBe("committed");
    await expectQuiescentAndBalanced();
  });

  it("replays a retried request and rejects a reused key", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("pay"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    };
    await (await postTransfer(transfer)).body?.cancel();

    const retry = await postTransfer(transfer);
    expect(retry.status).toBe(200);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(await retry.json()).toEqual(transfer);

    const reused = await postTransfer({ ...transfer, amount: 41 });
    expect(reused.status).toBe(409);
    expect((await reused.json<ErrorBody>()).error).toBe("idempotency_conflict");

    expect(await balanceOf(alice)).toBe(60);
    expect(await balanceOf(bob)).toBe(40);
  });

  it("applies a transfer once when many identical requests race", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("pay"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    };
    const responses = await Promise.all(
      Array.from({ length: 12 }, () => postTransfer(transfer)),
    );
    for (const response of responses) {
      expect([200, 201]).toContain(response.status);
      await response.body?.cancel();
    }
    expect(await balanceOf(alice)).toBe(60);
    expect(await balanceOf(bob)).toBe(40);
    await expectQuiescentAndBalanced();
  });

  it("aborts on insufficient funds, releasing the other shard's hold", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("pay"),
      fromAccount: alice,
      toAccount: bob,
      amount: FUNDING + 1,
    };
    const response = await postTransfer(transfer);
    expect(response.status).toBe(422);
    expect((await response.json<ErrorBody>()).error).toBe("insufficient_funds");

    expect(await balanceOf(alice)).toBe(FUNDING);
    expect(await balanceOf(bob)).toBe(0);
    expect(await txnOf(transfer.transferId)).toMatchObject({
      state: "aborted",
      failure: { code: "insufficient_funds" },
    });
    await expectQuiescentAndBalanced();
  });

  it("aborts when an account does not exist", async () => {
    const { alice } = await openAccounts();
    const ghost = uniqueOnShard("ghost", "shard-1");
    const response = await postTransfer({
      transferId: unique("pay"),
      fromAccount: alice,
      toAccount: ghost,
      amount: 10,
    });
    expect(response.status).toBe(404);
    expect((await response.json<ErrorBody>()).error).toBe("account_not_found");
    expect(await balanceOf(alice)).toBe(FUNDING);
    await expectQuiescentAndBalanced();
  });

  it("lets an aborted transfer id be used again, like a failed local transfer", async () => {
    const { bank, alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("pay"),
      fromAccount: alice,
      toAccount: bob,
      amount: FUNDING + 50,
    };
    expect((await postTransfer(transfer)).status).toBe(422);

    const topUp = await postTransfer({
      transferId: unique("fund"),
      fromAccount: bank,
      toAccount: alice,
      amount: 50,
    });
    await topUp.body?.cancel();

    const retry = await postTransfer(transfer);
    expect(retry.status).toBe(201);
    await retry.body?.cancel();
    expect(await balanceOf(alice)).toBe(0);
    expect(await balanceOf(bob)).toBe(FUNDING + 50);
    await expectQuiescentAndBalanced();
  });

  it("joins a transfer already in flight when it arrives on the single-shard path", async () => {
    // Two accounts on ONE shard, but the transfer was started through the
    // coordinator (as if they had been on different shards at the time).
    const home = "shard-3";
    const from = uniqueOnShard("from", home);
    const to = uniqueOnShard("to", home);
    await directory().getMap();
    await shardStub(home).createAccount(from, "system");
    await shardStub(home).createAccount(to, "user");
    const transfer = {
      transferId: unique("pay"),
      fromAccount: from,
      toAccount: to,
      amount: 25,
    };
    await recordOnly(transfer);
    expect(
      await coordinatorStub(transfer.transferId).advance(transfer.transferId),
    ).toBe("committing");
    expect(await pendingHolds()).toBe(2);

    // The client retries. The shard refuses to apply the transfer locally
    // while its legs are held, and the Worker hands it to the coordinator.
    const response = await postTransfer(transfer);
    expect(response.status).toBe(201);
    await response.body?.cancel();
    expect(await balanceOf(to)).toBe(25);
    await expectQuiescentAndBalanced();
  });
});

/**
 * The acceptance test of the cross-shard step: stop the protocol after
 * every durable step, drop every object from memory, and check that
 * recovery reaches the one correct outcome and the ledger invariant holds.
 *
 * A "crash point" builds the exact durable state the protocol leaves at
 * that step, by performing the steps before it by hand.
 */
type CrashPoint = (transfer: TransferRequest) => Promise<void>;

async function prepareLeg(leg: TransferLeg): Promise<void> {
  const result = await ownerStub(leg.accountId).prepareTransfer(
    leg,
    REQUEST_ID,
  );
  // A refusal is a legitimate durable state too (the abort scenarios).
  expect(result.ok || result.error.code === "insufficient_funds").toBe(true);
}

async function decide(transfer: TransferRequest): Promise<string> {
  return coordinatorStub(transfer.transferId).advance(transfer.transferId);
}

const COMMIT_CRASH_POINTS: [string, CrashPoint][] = [
  ["the transaction is recorded but nothing was sent", recordOnly],
  [
    "only the debit leg is prepared",
    async (transfer) => {
      await recordOnly(transfer);
      await prepareLeg(legsOf(transfer).debit);
    },
  ],
  [
    "only the credit leg is prepared",
    async (transfer) => {
      await recordOnly(transfer);
      await prepareLeg(legsOf(transfer).credit);
    },
  ],
  [
    "both legs are prepared but no decision is recorded",
    async (transfer) => {
      await recordOnly(transfer);
      await prepareLeg(legsOf(transfer).debit);
      await prepareLeg(legsOf(transfer).credit);
    },
  ],
  [
    "commit is decided but no shard was told",
    async (transfer) => {
      await recordOnly(transfer);
      expect(await decide(transfer)).toBe("committing");
    },
  ],
  [
    "only the debit shard has committed",
    async (transfer) => {
      await recordOnly(transfer);
      await decide(transfer);
      const { debit } = legsOf(transfer);
      await ownerStub(debit.accountId).commitTransfer(debit, REQUEST_ID);
    },
  ],
  [
    "only the credit shard has committed",
    async (transfer) => {
      await recordOnly(transfer);
      await decide(transfer);
      const { credit } = legsOf(transfer);
      await ownerStub(credit.accountId).commitTransfer(credit, REQUEST_ID);
    },
  ],
  [
    "both shards have committed but the coordinator has not recorded it",
    async (transfer) => {
      await recordOnly(transfer);
      await decide(transfer);
      for (const leg of Object.values(legsOf(transfer))) {
        await ownerStub(leg.accountId).commitTransfer(leg, REQUEST_ID);
      }
    },
  ],
];

const ABORT_CRASH_POINTS: [string, CrashPoint][] = [
  ["the transaction is recorded but nothing was sent", recordOnly],
  [
    "the credit leg is prepared and the debit leg was not asked yet",
    async (transfer) => {
      await recordOnly(transfer);
      await prepareLeg(legsOf(transfer).credit);
    },
  ],
  [
    "the debit leg was refused, the credit leg is prepared, no decision yet",
    async (transfer) => {
      await recordOnly(transfer);
      await prepareLeg(legsOf(transfer).credit);
      await prepareLeg(legsOf(transfer).debit);
    },
  ],
  [
    "abort is decided but no shard was told",
    async (transfer) => {
      await recordOnly(transfer);
      expect(await decide(transfer)).toBe("aborting");
    },
  ],
  [
    "only the credit shard has aborted",
    async (transfer) => {
      await recordOnly(transfer);
      await decide(transfer);
      const { credit } = legsOf(transfer);
      await ownerStub(credit.accountId).abortTransfer(credit, REQUEST_ID);
    },
  ],
];

/** Everything in memory is lost: coordinator, Directory and all shards. */
async function powerCut(transferId: string): Promise<void> {
  await evictIfRunning(coordinatorStub(transferId));
  await evictEverything();
}

describe("crash at every protocol step: commit path", () => {
  describe.each(COMMIT_CRASH_POINTS)("when %s", (_label, crashPoint) => {
    async function crashed(): Promise<{
      fixture: Fixture;
      transfer: TransferRequest;
    }> {
      const fixture = await openAccounts();
      const transfer = {
        transferId: unique("pay"),
        fromAccount: fixture.alice,
        toAccount: fixture.bob,
        amount: 40,
      };
      await crashPoint(transfer);
      await powerCut(transfer.transferId);
      return { fixture, transfer };
    }

    async function expectCommittedOnce({ alice, bob }: Fixture): Promise<void> {
      expect(await balanceOf(alice)).toBe(FUNDING - 40);
      expect(await balanceOf(bob)).toBe(40);
      await expectQuiescentAndBalanced();
    }

    it("the recovery alarm commits it exactly once", async () => {
      const { fixture, transfer } = await crashed();
      expect(await fireCoordinatorAlarm(transfer.transferId)).toBe(true);
      expect((await txnOf(transfer.transferId))?.state).toBe("committed");
      await expectCommittedOnce(fixture);
    });

    it("a client retry commits it exactly once", async () => {
      const { fixture, transfer } = await crashed();
      const retry = await postTransfer(transfer);
      expect([200, 201]).toContain(retry.status);
      await retry.body?.cancel();
      await expectCommittedOnce(fixture);

      // A further retry and a late alarm change nothing.
      const again = await postTransfer(transfer);
      expect(again.status).toBe(200);
      await again.body?.cancel();
      await fireCoordinatorAlarm(transfer.transferId);
      await expectCommittedOnce(fixture);
    });
  });
});

describe("crash at every protocol step: abort path", () => {
  describe.each(ABORT_CRASH_POINTS)("when %s", (_label, crashPoint) => {
    async function crashed(): Promise<{
      fixture: Fixture;
      transfer: TransferRequest;
    }> {
      const fixture = await openAccounts();
      const transfer = {
        transferId: unique("pay"),
        fromAccount: fixture.alice,
        toAccount: fixture.bob,
        // More than alice has: the debit leg will be refused.
        amount: FUNDING + 1,
      };
      await crashPoint(transfer);
      await powerCut(transfer.transferId);
      return { fixture, transfer };
    }

    async function expectNothingMoved({ alice, bob }: Fixture): Promise<void> {
      expect(await balanceOf(alice)).toBe(FUNDING);
      expect(await balanceOf(bob)).toBe(0);
      await expectQuiescentAndBalanced();
    }

    it("the recovery alarm aborts it and releases every hold", async () => {
      const { fixture, transfer } = await crashed();
      expect(await fireCoordinatorAlarm(transfer.transferId)).toBe(true);
      expect(await txnOf(transfer.transferId)).toMatchObject({
        state: "aborted",
        failure: { code: "insufficient_funds" },
      });
      await expectNothingMoved(fixture);
    });

    it("a client retry reports the failure and releases every hold", async () => {
      const { fixture, transfer } = await crashed();
      const retry = await postTransfer(transfer);
      expect(retry.status).toBe(422);
      await retry.body?.cancel();
      await expectNothingMoved(fixture);
    });
  });
});

/** Makes every hold on a shard due for its in-doubt check right now. */
async function makeHoldsDue(shard: DurableObjectStub<Shard>): Promise<void> {
  await runInDurableObject(shard, (_instance: Shard, state) => {
    state.storage.sql.exec("UPDATE holds SET check_at = 0");
  });
}

describe("attempts of a reused transfer id", () => {
  /**
   * The reviewer's money-loss scenario. Attempt 1 (alice -> a missing
   * account) aborts, but a slow, superseded prepare leaves a hold on alice
   * behind. The id is then reused for a different transfer (attempt 2),
   * which decides to commit. When alice's shard asks about its leftover
   * hold, it must be told to abort: committing it would debit alice for a
   * transfer nobody decided, with no matching credit anywhere.
   */
  it("never commits a hold left behind by an earlier, aborted attempt", async () => {
    const { bank, alice, bob } = await openAccounts();
    const ghost = uniqueOnShard("ghost", "shard-1");
    const transferId = unique("reused");

    const first = await postTransfer({
      transferId,
      fromAccount: alice,
      toAccount: ghost,
      amount: 40,
    });
    expect(first.status).toBe(404);
    await first.body?.cancel();
    const aborted = await txnOf(transferId);
    expect(aborted).toMatchObject({ state: "aborted" });
    const firstAttempt = aborted?.attempt ?? 0;

    // The late prepare of attempt 1 lands after the abort.
    const leftover: TransferLeg = {
      transferId,
      accountId: alice,
      counterparty: ghost,
      amount: -40,
      attempt: firstAttempt,
    };
    await prepareLeg(leftover);
    expect(await pendingHolds()).toBe(1);

    // The id is reused for bank -> bob, which gets as far as committing.
    const second = {
      transferId,
      fromAccount: bank,
      toAccount: bob,
      amount: 25,
    };
    await recordOnly(second);
    expect((await txnOf(transferId))?.attempt).toBeGreaterThan(firstAttempt);
    expect(await decide(second)).toBe("committing");

    // Alice's shard settles its leftover hold.
    await makeHoldsDue(ownerStub(alice));
    await runDurableObjectAlarm(ownerStub(alice));
    expect(await balanceOf(alice)).toBe(FUNDING);

    // The second attempt still completes normally.
    await fireCoordinatorAlarm(transferId);
    expect((await txnOf(transferId))?.state).toBe("committed");
    expect(await balanceOf(bob)).toBe(25);
    await expectQuiescentAndBalanced();
  });

  it("answers abort for a leg that does not match the current attempt", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("pay"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    };
    await recordOnly(transfer);
    expect(await decide(transfer)).toBe("committing");
    const coordinator = coordinatorStub(transfer.transferId);
    const { debit } = legsOf(transfer);

    expect(await coordinator.resolve(debit)).toBe("commit");
    for (const stranger of [
      { ...debit, attempt: debit.attempt + 1 },
      { ...debit, amount: -41 },
      { ...debit, counterparty: "someone-else" },
      { ...debit, accountId: "someone-else" },
    ]) {
      expect(await coordinator.resolve(stranger)).toBe("abort");
    }
    // Finish, so the test leaves no holds behind.
    await fireCoordinatorAlarm(transfer.transferId);
  });

  it("gives a hold of an earlier attempt of the same transfer the current decision", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("pay"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    };
    await recordOnly(transfer);
    const earlier = legsOf(transfer).debit;
    // Attempt 1 aborted; the client sends the same transfer again.
    await runInDurableObject(
      coordinatorStub(transfer.transferId),
      (_instance: Coordinator, state) => {
        state.storage.sql.exec(
          "UPDATE txns SET state = 'aborted' WHERE transfer_id = ?",
          transfer.transferId,
        );
      },
    );
    await recordOnly(transfer);
    expect(legsOf(transfer).debit.attempt).toBeGreaterThan(earlier.attempt);
    const coordinator = coordinatorStub(transfer.transferId);
    // Only a promoted copy restored to before attempt 2 adopted the hold
    // can still hold attempt 1's leg: it waits for, then takes, the
    // current decision.
    expect(await coordinator.resolve(earlier)).toBe("pending");
    expect(await decide(transfer)).toBe("committing");
    expect(await coordinator.resolve(earlier)).toBe("commit");
    for (const stranger of [
      { ...earlier, amount: -41 },
      { ...earlier, counterparty: "someone-else" },
    ]) {
      expect(await coordinator.resolve(stranger)).toBe("abort");
    }
    await fireCoordinatorAlarm(transfer.transferId);
    expect(await coordinator.resolve(earlier)).toBe("commit");
    expect(await balanceOf(alice)).toBe(FUNDING - 40);
  });

  it("cleans up a hold that a run prepared after its attempt was aborted", async () => {
    const { alice } = await openAccounts();
    const ghost = uniqueOnShard("ghost", "shard-1");
    const transfer = {
      transferId: unique("pay"),
      fromAccount: alice,
      toAccount: ghost,
      amount: 40,
    };
    await recordOnly(transfer);
    // Two runs of the same phase at once, as when the recovery alarm
    // overlaps the inline run. Whichever loses the race must not leave
    // alice's funds held.
    const coordinator = coordinatorStub(transfer.transferId);
    await Promise.all([
      coordinator.advance(transfer.transferId),
      coordinator.advance(transfer.transferId),
    ]);
    await fireCoordinatorAlarm(transfer.transferId);
    expect((await txnOf(transfer.transferId))?.state).toBe("aborted");
    expect(await pendingHolds()).toBe(0);
    expect(await balanceOf(alice)).toBe(FUNDING);
  });
});

describe("a run whose attempt is superseded", () => {
  it("never reports the newer attempt's outcome as its own", async () => {
    const { bank, alice, bob } = await openAccounts();
    const ghost = uniqueOnShard("ghost", "shard-1");
    const transferId = unique("reused");
    const doomed = {
      transferId,
      fromAccount: alice,
      toAccount: ghost,
      amount: 40,
    };
    const other = { transferId, fromAccount: bank, toAccount: bob, amount: 25 };

    const result = await runInDurableObject(
      coordinatorStub(transferId),
      async (instance: Coordinator) => {
        // As soon as the first attempt has aborted, a second request reuses
        // the id (it may run while the first run is still awaiting).
        // The phase that ends it (two-phase.ts runPhase calls finish).
        const finish = instance["finish"].bind(instance);
        let reused = false;
        instance["finish"] = async (record, terminal) => {
          await finish(record, terminal);
          if (terminal === "aborted" && !reused) {
            reused = true;
            instance.begin(other, REQUEST_ID);
          }
        };
        return instance.run(doomed, REQUEST_ID);
      },
    );
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe("transfer_in_progress");

    // The second attempt is still driven to completion by the alarm.
    await fireCoordinatorAlarm(transferId);
    expect((await txnOf(transferId))?.state).toBe("committed");
    expect(await balanceOf(bob)).toBe(25);
    expect(await balanceOf(alice)).toBe(FUNDING);
    await expectQuiescentAndBalanced();
  });
});

describe("in-doubt resolution by a participant", () => {
  it("aborts a hold whose coordinator has no record of the transaction", async () => {
    const { alice, bob } = await openAccounts();
    const { debit } = legsOf({
      transferId: unique("orphan"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    });
    // A prepare that arrives after its transaction is over and forgotten.
    await prepareLeg(debit);
    expect(await pendingHolds()).toBe(1);

    await makeHoldsDue(ownerStub(alice));
    expect(await runDurableObjectAlarm(ownerStub(alice))).toBe(true);

    expect(await pendingHolds()).toBe(0);
    expect(await balanceOf(alice)).toBe(FUNDING);
  });

  it("aborts a prepare that arrives after the transaction was aborted", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("pay"),
      fromAccount: alice,
      toAccount: bob,
      amount: FUNDING + 1,
    };
    expect((await postTransfer(transfer)).status).toBe(422);
    // The delayed duplicate of the credit prepare lands now.
    await prepareLeg(legsOf(transfer).credit);
    expect(await pendingHolds()).toBe(1);

    await makeHoldsDue(ownerStub(bob));
    await runDurableObjectAlarm(ownerStub(bob));
    expect(await pendingHolds()).toBe(0);
    expect(await balanceOf(bob)).toBe(0);
  });

  it("commits its leg when the coordinator decided commit but never said so", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("pay"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    };
    await recordOnly(transfer);
    expect(await decide(transfer)).toBe("committing");
    await powerCut(transfer.transferId);

    // The coordinator stays silent; each shard finds out by asking.
    for (const account of [alice, bob]) {
      await makeHoldsDue(ownerStub(account));
      expect(await runDurableObjectAlarm(ownerStub(account))).toBe(true);
    }
    expect(await balanceOf(alice)).toBe(FUNDING - 40);
    expect(await balanceOf(bob)).toBe(40);
    expect(await pendingHolds()).toBe(0);

    // When the coordinator does wake up, it only has to notice it is done.
    await fireCoordinatorAlarm(transfer.transferId);
    expect((await txnOf(transfer.transferId))?.state).toBe("committed");
    await expectQuiescentAndBalanced();
  });

  it("keeps the hold while the coordinator is still undecided", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("pay"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    };
    await recordOnly(transfer);
    await prepareLeg(legsOf(transfer).debit);

    await makeHoldsDue(ownerStub(alice));
    await runDurableObjectAlarm(ownerStub(alice));

    // Still held, and still watched: the alarm is armed for another look.
    expect(await pendingHolds()).toBe(1);
    const nextCheck = await runInDurableObject(
      ownerStub(alice),
      (_instance: Shard, state) => state.storage.getAlarm(),
    );
    expect(nextCheck).not.toBeNull();
    // The funds stay reserved meanwhile.
    const other = await postTransfer({
      transferId: unique("pay"),
      fromAccount: alice,
      toAccount: bob,
      amount: FUNDING - 39,
    });
    expect(other.status).toBe(422);
    await other.body?.cancel();
  });

  it("survives an alarm run with nothing due", async () => {
    const { alice, bob } = await openAccounts();
    await prepareLeg(
      legsOf({
        transferId: unique("pay"),
        fromAccount: alice,
        toAccount: bob,
        amount: 1,
      }).debit,
    );
    // Not due yet: the run does nothing and re-arms itself.
    expect(await runDurableObjectAlarm(ownerStub(alice))).toBe(true);
    expect(await pendingHolds()).toBe(1);
  });
});

/** Returns an unused account id that hashes to `slot`. */
function accountInSlot(slot: number): string {
  for (;;) {
    const id = unique("acct");
    if (slotOf(id) === slot) {
      return id;
    }
  }
}

describe("transactions and rebalancing together", () => {
  it("delivers a commit to the new owner when a slot moves mid-transaction", async () => {
    const { bank } = await openAccounts();
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const [move] = (await status()).moves;
    if (move === undefined) {
      throw new Error("expected a planned move");
    }
    // An account in the slot that is about to move, and a transfer to it
    // that gets as far as the commit decision.
    const mover = accountInSlot(move.slot);
    await (
      await callJson("PUT", `/ledger/accounts/${mover}`, {})
    ).body?.cancel();
    const transfer = {
      transferId: unique("pay"),
      fromAccount: bank,
      toAccount: mover,
      amount: 70,
    };
    await recordOnly(transfer);
    expect(await decide(transfer)).toBe("committing");

    // Now the slot moves, hold included.
    await finishRebalance();
    const { map } = await status();
    expect(ownerOfSlot(map, move.slot)).toBe(move.to);
    expect((await shardStub(move.to).auditLedger()).pendingHolds).toBe(1);

    // Recovery addresses the account, not a shard, so it finds the new owner.
    await fireCoordinatorAlarm(transfer.transferId);
    expect((await txnOf(transfer.transferId))?.state).toBe("committed");
    expect(await balanceOf(mover)).toBe(70);
    await expectQuiescentAndBalanced();
  });

  it("never abandons a decided transaction while a shard is unreachable", async () => {
    const { bank } = await openAccounts();
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const [move] = (await status()).moves;
    if (move === undefined) {
      throw new Error("expected a planned move");
    }
    const frozen = accountInSlot(move.slot);
    await (
      await callJson("PUT", `/ledger/accounts/${frozen}`, {})
    ).body?.cancel();
    const transfer = {
      transferId: unique("pay"),
      fromAccount: bank,
      toAccount: frozen,
      amount: 70,
    };
    await recordOnly(transfer);
    expect(await decide(transfer)).toBe("committing");

    // Freeze the slot and leave it frozen: commits to it cannot land.
    await freezeFirstMove();
    const coordinator = coordinatorStub(transfer.transferId);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await fireCoordinatorAlarm(transfer.transferId)).toBe(true);
    }
    // Still decided, still trying: the alarm is armed again.
    expect(await txnOf(transfer.transferId)).toMatchObject({
      state: "committing",
      recoveryAttempts: 2,
    });
    const retryAt = await runInDurableObject(
      coordinator,
      (_instance: Coordinator, state) => state.storage.getAlarm(),
    );
    expect(retryAt).not.toBeNull();

    await finishRebalance();
    await fireCoordinatorAlarm(transfer.transferId);
    expect((await txnOf(transfer.transferId))?.state).toBe("committed");
    expect(await balanceOf(frozen)).toBe(70);
    await expectQuiescentAndBalanced();
  });

  it("gives up an undecided transaction after bounded attempts, releasing its holds", async () => {
    const { alice } = await openAccounts();
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const [move] = (await status()).moves;
    if (move === undefined) {
      throw new Error("expected a planned move");
    }
    const frozen = accountInSlot(move.slot);
    await (
      await callJson("PUT", `/ledger/accounts/${frozen}`, {})
    ).body?.cancel();
    await freezeFirstMove();

    const transfer = {
      transferId: unique("pay"),
      fromAccount: alice,
      toAccount: frozen,
      amount: 40,
    };
    // The client is told the outcome is unknown.
    const response = await postTransfer(transfer);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("1");
    await response.body?.cancel();
    // Alice's leg is held while the transaction is undecided.
    expect((await ownerStub(alice).auditLedger()).pendingHolds).toBe(1);

    for (let attempt = 0; attempt < MAX_PREPARE_RECOVERY_ATTEMPTS; attempt++) {
      await fireCoordinatorAlarm(transfer.transferId);
    }
    // Given up: decided abort, though the frozen shard has not heard yet.
    expect(await txnOf(transfer.transferId)).toMatchObject({
      state: "aborting",
      failure: { code: "unavailable" },
    });

    await finishRebalance();
    await fireCoordinatorAlarm(transfer.transferId);
    expect((await txnOf(transfer.transferId))?.state).toBe("aborted");
    expect(await balanceOf(alice)).toBe(FUNDING);
    await expectQuiescentAndBalanced();
  }, 60_000);
});

describe("pooled coordinators", () => {
  it("spreads transfer ids over a fixed pool, always the same way", () => {
    const names = new Set(
      Array.from({ length: 2_000 }, (_, index) =>
        coordinatorName(`transfer-${index}`),
      ),
    );
    expect(names.size).toBe(COORDINATOR_POOL_SIZE);
    expect(coordinatorName("pay-1")).toBe(coordinatorName("pay-1"));
    // Never a name a transfer id could take (the earlier scheme's names).
    for (const name of names) {
      expect(name).toMatch(/^pool#\d+$/);
    }
  });

  it("keeps many transactions in one object, each with its own record", async () => {
    const { alice, bob } = await openAccounts();
    // Transfer ids that share one coordinator object.
    const pool = coordinatorName("shared-0");
    const ids = Array.from({ length: 400 }, (_, index) => `shared-${index}`)
      .filter((id) => coordinatorName(id) === pool)
      .slice(0, 3);
    const responses = await Promise.all(
      ids.map((transferId, index) =>
        postTransfer({
          transferId,
          fromAccount: alice,
          toAccount: bob,
          amount: 10 + index,
        }),
      ),
    );
    for (const response of responses) {
      expect(response.status).toBe(201);
      await response.body?.cancel();
    }
    for (const [index, transferId] of ids.entries()) {
      expect(await txnOf(transferId)).toMatchObject({
        state: "committed",
        transfer: { amount: 10 + index },
      });
    }
    expect(await balanceOf(bob)).toBe(10 + 11 + 12);
    await expectQuiescentAndBalanced();
  });

  it("still settles a transfer begun by a coordinator of the earlier scheme", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("legacy"),
      fromAccount: alice,
      toAccount: bob,
      amount: 30,
    };
    const attempt = 1_700_000_000_000;
    recordedAttempts.set(transfer.transferId, attempt);
    const { debit, credit } = legsOf(transfer);
    // An object named after the transfer id, with the earlier one-row
    // schema, that had decided to commit when the deploy happened.
    const legacy = env.COORDINATOR.getByName(transfer.transferId);
    await runInDurableObject(legacy, async (_instance: Coordinator, state) => {
      const sql = state.storage.sql;
      // This release migrated it on construction: back to before it, then
      // the earlier scheme's tables.
      for (const { name } of sql
        .exec<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table'
             AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`,
        )
        .toArray()) {
        sql.exec(`DROP TABLE "${name}"`);
      }
      sql.exec(
        `CREATE TABLE schema_version (
           version INTEGER PRIMARY KEY, name TEXT NOT NULL,
           applied_at INTEGER NOT NULL)`,
      );
      sql.exec(
        `INSERT INTO schema_version VALUES
           (1, 'transaction record', 0), (2, 'attempt number', 0)`,
      );
      sql.exec(
        `CREATE TABLE txn (
           id INTEGER PRIMARY KEY CHECK (id = 1), transfer_id TEXT NOT NULL,
           from_account TEXT NOT NULL, to_account TEXT NOT NULL,
           amount INTEGER NOT NULL, state TEXT NOT NULL,
           failure_code TEXT, failure_reason TEXT,
           replayed INTEGER NOT NULL DEFAULT 0, request_id TEXT NOT NULL,
           recovery_attempts INTEGER NOT NULL DEFAULT 0, purge_at INTEGER,
           attempt INTEGER NOT NULL DEFAULT 1)`,
      );
      sql.exec(
        `INSERT INTO txn (id, transfer_id, from_account, to_account, amount,
                          state, request_id, attempt)
         VALUES (1, ?, ?, ?, ?, 'committing', 'old', ?)`,
        transfer.transferId,
        transfer.fromAccount,
        transfer.toAccount,
        transfer.amount,
        attempt,
      );
      // Its recovery alarm, as the earlier scheme always left armed.
      await state.storage.setAlarm(runtimeNow() + 5_000);
    });
    // The deploy: the next request starts this release on that storage.
    await evictDurableObject(legacy);
    await prepareLeg(debit);
    await prepareLeg(credit);

    // The shards' in-doubt checks find no record in the pool, ask the
    // object named after the transfer, and commit.
    for (const leg of [debit, credit]) {
      await makeHoldsDue(ownerStub(leg.accountId));
      await runDurableObjectAlarm(ownerStub(leg.accountId));
    }
    expect(await pendingHolds()).toBe(0);
    expect(await balanceOf(bob)).toBe(30);
    // The old object moved its record into the new table and finishes too.
    expect(await legacy.status(transfer.transferId)).toMatchObject({
      state: "committing",
      attempt,
    });
    expect(await runDurableObjectAlarm(legacy)).toBe(true);
    expect((await legacy.status(transfer.transferId))?.state).toBe("committed");
    await expectQuiescentAndBalanced();
  });

  it("aborts a hold no coordinator knows", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("orphan"),
      fromAccount: alice,
      toAccount: bob,
      amount: 30,
    };
    recordedAttempts.set(transfer.transferId, 5);
    const { debit } = legsOf(transfer);
    await prepareLeg(debit);
    await makeHoldsDue(ownerStub(alice));
    await runDurableObjectAlarm(ownerStub(alice));
    expect(await pendingHolds()).toBe(0);
    expect(await balanceOf(alice)).toBe(FUNDING);
  });
});

describe("coordinator record lifetime", () => {
  it("deletes its record after the retention time, and still replays", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("pay"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    };
    await (await postTransfer(transfer)).body?.cancel();
    const coordinator = coordinatorStub(transfer.transferId);

    // An alarm before the retention time must not delete anything.
    await fireCoordinatorAlarm(transfer.transferId);
    expect((await txnOf(transfer.transferId))?.state).toBe("committed");

    await runInDurableObject(coordinator, (_instance: Coordinator, state) => {
      state.storage.sql.exec(
        "UPDATE txns SET purge_at = 0, due_at = 0 WHERE transfer_id = ?",
        transfer.transferId,
      );
    });
    expect(await fireCoordinatorAlarm(transfer.transferId)).toBe(true);
    expect(await txnOf(transfer.transferId)).toBeNull();

    // The ledger entries are the lasting record: a retry long after the
    // purge is still recognised, and moves nothing.
    const retry = await postTransfer(transfer);
    expect(retry.status).toBe(200);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    await retry.body?.cancel();
    expect(await balanceOf(alice)).toBe(FUNDING - 40);

    const reused = await postTransfer({ ...transfer, amount: 41 });
    expect(reused.status).toBe(409);
    await reused.body?.cancel();
    await expectQuiescentAndBalanced();
  });

  it("validates the request before recording anything", async () => {
    const result = await coordinatorStub("t-invalid").run(
      {
        transferId: "t-invalid",
        fromAccount: "same",
        toAccount: "same",
        amount: 1,
      },
      REQUEST_ID,
    );
    expect(result.ok === false && result.error.code).toBe("invalid_request");
    expect(await txnOf("t-invalid")).toBeNull();
  });
});

/**
 * The ledger invariant, across shards: random transfers between accounts on
 * all shards, sent concurrently, with duplicates and with evictions between
 * rounds.
 */
describe("invariant across shards", () => {
  const USERS_PER_SHARD = 2;
  const ROUNDS = 4;
  const TRANSFERS_PER_ROUND = 30;

  it("keeps total money constant and applies each transfer once", async () => {
    const bank = uniqueOnShard("bank", "shard-0");
    await (
      await callJson("PUT", `/ledger/accounts/${bank}`, { kind: "system" })
    ).body?.cancel();
    const users: string[] = [];
    for (let shard = 0; shard < INITIAL_SHARD_COUNT; shard++) {
      for (let index = 0; index < USERS_PER_SHARD; index++) {
        const user = uniqueOnShard("user", `shard-${shard}`);
        users.push(user);
        await (
          await callJson("PUT", `/ledger/accounts/${user}`, {})
        ).body?.cancel();
        const funded = await postTransfer({
          transferId: `fund-${user}`,
          fromAccount: bank,
          toAccount: user,
          amount: FUNDING,
        });
        expect(funded.status).toBe(201);
        await funded.body?.cancel();
      }
    }

    const random = seededRandom(6);
    // Safe: the index is always below users.length.
    const pick = (): string =>
      users[Math.floor(random() * users.length)] as string;
    const expected = new Map(users.map((user) => [user, FUNDING]));
    const statusCounts = new Map<number, number>();
    let crossShard = 0;

    for (let round = 0; round < ROUNDS; round++) {
      const sends: TransferRequest[] = [];
      for (let index = 0; index < TRANSFERS_PER_ROUND; index++) {
        const fromAccount = pick();
        let toAccount = pick();
        while (toAccount === fromAccount) {
          toAccount = pick();
        }
        const transfer = {
          transferId: unique("inv"),
          fromAccount,
          toAccount,
          amount: 1 + Math.floor(random() * 90),
        };
        if (initialOwner(fromAccount) !== initialOwner(toAccount)) {
          crossShard += 1;
        }
        // Every third transfer is sent twice, as a client retry would.
        sends.push(transfer, ...(index % 3 === 0 ? [transfer] : []));
      }

      const responses = await Promise.all(sends.map(postTransfer));
      const applied = new Set<string>();
      for (const [index, response] of responses.entries()) {
        // Safe: responses and sends have the same length.
        const transfer = sends[index] as TransferRequest;
        statusCounts.set(
          response.status,
          (statusCounts.get(response.status) ?? 0) + 1,
        );
        await response.body?.cancel();
        expect([200, 201, 422]).toContain(response.status);
        if (response.status === 422 || applied.has(transfer.transferId)) {
          continue;
        }
        applied.add(transfer.transferId);
        expected.set(
          transfer.fromAccount,
          (expected.get(transfer.fromAccount) ?? 0) - transfer.amount,
        );
        expected.set(
          transfer.toAccount,
          (expected.get(transfer.toAccount) ?? 0) + transfer.amount,
        );
      }

      await evictEverything();
      await expectQuiescentAndBalanced();
    }

    // The run must have exercised commits, replays, refusals and 2PC.
    for (const code of [200, 201, 422]) {
      expect(statusCounts.get(code) ?? 0).toBeGreaterThan(0);
    }
    expect(crossShard).toBeGreaterThan(30);

    let total = 0;
    for (const user of users) {
      const balance = await balanceOf(user);
      expect(balance).toBe(expected.get(user));
      expect(balance).toBeGreaterThanOrEqual(0);
      total += balance;
    }
    expect(total).toBe(users.length * FUNDING);
    expect(await balanceOf(bank)).toBe(-users.length * FUNDING);
  }, 60_000);
});

/**
 * A restored copy put into service in place of its shard (a promotion)
 * holds that shard's state as of the restore point, while the other shard
 * and the coordinator went on. These tests build that state on the live
 * cluster by changing one shard's rows by hand.
 */
describe("a leg rewound by a restore", () => {
  it("commits a restored hold whose transfer committed and was forgotten", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("rewound"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    };
    await recordOnly(transfer);
    expect(await decide(transfer)).toBe("committing");
    // The credit commits; alice's shard is a copy restored to before its
    // debit committed, so it still holds the debit.
    const { credit } = legsOf(transfer);
    expect((await ownerStub(bob).commitTransfer(credit, REQUEST_ID)).ok).toBe(
      true,
    );
    // The coordinator's record is deleted after its retention time.
    await runInDurableObject(
      coordinatorStub(transfer.transferId),
      (_instance: Coordinator, state) => {
        state.storage.sql.exec(
          "DELETE FROM txns WHERE transfer_id = ?",
          transfer.transferId,
        );
      },
    );
    await makeHoldsDue(ownerStub(alice));
    await runDurableObjectAlarm(ownerStub(alice));
    expect(await pendingHolds()).toBe(0);
    expect(await balanceOf(bob)).toBe(40);
    expect(await balanceOf(alice)).toBe(FUNDING - 40);
    await expectQuiescentAndBalanced();
  });

  it("aborts a forgotten hold whose other leg holds nothing either", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("rewound"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    };
    recordedAttempts.set(transfer.transferId, 7);
    const { debit, credit } = legsOf(transfer);
    await prepareLeg(debit);
    await prepareLeg(credit);
    for (const account of [alice, bob]) {
      await makeHoldsDue(ownerStub(account));
      await runDurableObjectAlarm(ownerStub(account));
    }
    expect(await pendingHolds()).toBe(0);
    expect(await balanceOf(alice)).toBe(FUNDING);
    expect(await balanceOf(bob)).toBe(0);
  });

  /** A fresh account id in `slot`. */
  function accountIn(slot: number): string {
    for (;;) {
      const id = unique("acct");
      if (slotOf(id) === slot) return id;
    }
  }

  it("keeps a committed transfer whole when it is sent again after a purge and that attempt is given up", async () => {
    const { alice } = await openAccounts();
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const [move] = (await status()).moves;
    if (move === undefined) throw new Error("no move planned");
    const payee = accountIn(move.slot);
    await (
      await callJson("PUT", `/ledger/accounts/${payee}`, {})
    ).body?.cancel();
    const transfer = {
      transferId: unique("resent"),
      fromAccount: alice,
      toAccount: payee,
      amount: 40,
    };
    // Attempt 1 commits on the payee; alice's shard is a promoted copy
    // restored to before its debit committed, so it still holds attempt
    // 1's debit; the coordinator's record is purged a day later.
    await recordOnly(transfer);
    expect(await decide(transfer)).toBe("committing");
    const { credit } = legsOf(transfer);
    expect((await ownerStub(payee).commitTransfer(credit, REQUEST_ID)).ok).toBe(
      true,
    );
    await runInDurableObject(
      coordinatorStub(transfer.transferId),
      (_instance: Coordinator, state) => {
        state.storage.sql.exec(
          "DELETE FROM txns WHERE transfer_id = ?",
          transfer.transferId,
        );
      },
    );
    expect(await pendingHolds()).toBe(1);
    // The client sends it again while the payee's slot cannot be reached:
    // attempt 2 adopts alice's hold, and is given up.
    await freezeFirstMove();
    const resent = await postTransfer(transfer);
    expect(resent.status).toBe(503);
    await resent.body?.cancel();
    for (let run = 0; run < MAX_PREPARE_RECOVERY_ATTEMPTS; run++) {
      await fireCoordinatorAlarm(transfer.transferId);
    }
    expect((await txnOf(transfer.transferId))?.state).toBe("aborting");
    await finishRebalance();
    await fireCoordinatorAlarm(transfer.transferId);
    expect((await txnOf(transfer.transferId))?.state).toBe("aborted");
    // The abort gave the hold back to attempt 1, which no record
    // remembers: alice's shard settles it from the payee's ledger.
    expect(await pendingHolds()).toBe(1);
    await makeHoldsDue(ownerStub(alice));
    await runDurableObjectAlarm(ownerStub(alice));
    expect(await balanceOf(payee)).toBe(40);
    expect(await balanceOf(alice)).toBe(FUNDING - 40);
    await expectQuiescentAndBalanced();
  });

  it("answers unknown for a hold of an attempt from before the record existed", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("purged"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    };
    await recordOnly(transfer);
    const { debit } = legsOf(transfer);
    const earlier = { ...debit, attempt: debit.attempt - 1 };
    const coordinator = coordinatorStub(transfer.transferId);
    // Pending while the current attempt prepares (an older attempt of the
    // same leg takes the current decision)...
    expect(await coordinator.resolve(earlier)).toBe("pending");
    // ...and once it aborted, unknown: the record never knew that attempt.
    await runInDurableObject(coordinator, (_instance: Coordinator, state) => {
      state.storage.sql.exec(
        "UPDATE txns SET state = 'aborted' WHERE transfer_id = ?",
        transfer.transferId,
      );
    });
    expect(await coordinator.resolve(earlier)).toBe("unknown");
    expect(await coordinator.resolve({ ...earlier, amount: -41 })).toBe(
      "unknown",
    );
    // An attempt the record did know, and aborted, is told to abort, also
    // after the id was sent again.
    expect(await coordinator.resolve(debit)).toBe("abort");
    await recordOnly(transfer);
    expect(await coordinator.resolve(debit)).toBe("pending");
    await runInDurableObject(coordinator, (_instance: Coordinator, state) => {
      state.storage.sql.exec(
        "UPDATE txns SET state = 'aborted' WHERE transfer_id = ?",
        transfer.transferId,
      );
    });
    expect(await coordinator.resolve(debit)).toBe("abort");
    expect(await coordinator.resolve(earlier)).toBe("unknown");
  });

  it("never aborts, from a run of a superseded attempt, a leg of that attempt", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("superseded"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    };
    // Attempt 1 commits; bob's credit is applied, and alice's shard is a
    // promoted copy restored to when it held attempt 1's debit.
    await recordOnly(transfer);
    const first = await txnOf(transfer.transferId);
    if (first === null) throw new Error("no record");
    expect(await decide(transfer)).toBe("committing");
    const { credit } = legsOf(transfer);
    expect((await ownerStub(bob).commitTransfer(credit, REQUEST_ID)).ok).toBe(
      true,
    );
    // The record is purged; the id is sent again, and that attempt ends
    // aborted before it prepared anything.
    await runInDurableObject(
      coordinatorStub(transfer.transferId),
      (_instance: Coordinator, state) => {
        state.storage.sql.exec(
          "DELETE FROM txns WHERE transfer_id = ?",
          transfer.transferId,
        );
      },
    );
    await recordOnly(transfer);
    await runInDurableObject(
      coordinatorStub(transfer.transferId),
      (_instance: Coordinator, state) => {
        state.storage.sql.exec(
          "UPDATE txns SET state = 'aborted' WHERE transfer_id = ?",
          transfer.transferId,
        );
      },
    );
    // A late run of attempt 1's prepare (one that read the record while
    // attempt 1 was preparing) finishes now: alice votes "prepared", bob
    // "applied". Attempt 1 committed; the run must not abort its legs.
    await runInDurableObject(
      coordinatorStub(transfer.transferId),
      async (instance: Coordinator) => {
        const run = instance as unknown as {
          prepare(record: TxnRecord): Promise<void>;
        };
        await run.prepare(first);
      },
    );
    expect(await pendingHolds()).toBe(1);
    // alice's in-doubt check settles the hold from bob's ledger.
    await makeHoldsDue(ownerStub(alice));
    await runDurableObjectAlarm(ownerStub(alice));
    expect(await balanceOf(alice)).toBe(FUNDING - 40);
    expect(await balanceOf(bob)).toBe(40);
    await expectQuiescentAndBalanced();
  });

  it("commits a committing transfer's leg held by an earlier attempt, recording nothing lost", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("older"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    };
    await recordOnly(transfer);
    expect(await decide(transfer)).toBe("committing");
    // alice's shard is a promoted copy restored to when it held the
    // previous attempt's hold of the same leg.
    await runInDurableObject(ownerStub(alice), (_instance: Shard, state) => {
      state.storage.sql.exec(
        "UPDATE holds SET attempt = attempt - 1 WHERE transfer_id = ?",
        transfer.transferId,
      );
    });
    expect(await decide(transfer)).toBe("committed");
    expect((await txnOf(transfer.transferId))?.failure).toBeNull();
    expect(await balanceOf(alice)).toBe(FUNDING - 40);
    expect(await balanceOf(bob)).toBe(40);
    await expectQuiescentAndBalanced();
  });

  it("never applies a leg the commit recorded as lost", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("lost"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    };
    await recordOnly(transfer);
    expect(await decide(transfer)).toBe("committing");
    await runInDurableObject(ownerStub(bob), (_instance: Shard, state) => {
      state.storage.sql.exec(
        "DELETE FROM holds WHERE transfer_id = ?",
        transfer.transferId,
      );
    });
    expect(await decide(transfer)).toBe("committed");
    expect((await txnOf(transfer.transferId))?.failure?.code).toBe(
      "transfer_not_prepared",
    );
    // An in-doubt check of the attempt's leg would be told to abort...
    const { credit } = legsOf(transfer);
    expect(await coordinatorStub(transfer.transferId).resolve(credit)).toBe(
      "abort",
    );
    // ...but a late prepare of the attempt reaching bob's shard holds
    // nothing at all: the commit left a tombstone of the lost leg. So a
    // late copy of the commit, arriving after it, applies nothing either.
    const late = await ownerStub(bob).prepareTransfer(credit, REQUEST_ID);
    expect(late.ok ? late.value : late.error.code).toBe("transfer_in_progress");
    expect(await pendingHolds()).toBe(0);
    const lateCommit = await ownerStub(bob).commitTransfer(credit, REQUEST_ID);
    expect(lateCommit.ok ? "ok" : lateCommit.error.code).toBe(
      "transfer_not_prepared",
    );
    expect(await balanceOf(bob)).toBe(0);
    // The transfer sent again, which is how the runbook puts a lost leg
    // right, is a later attempt and is not refused.
    const resent = { ...credit, attempt: credit.attempt + 1 };
    const prepared = await ownerStub(bob).prepareTransfer(resent, REQUEST_ID);
    expect(prepared.ok ? prepared.value : prepared.error.code).toBe("prepared");
    await ownerStub(bob).abortTransfer(resent, REQUEST_ID);
    expect(await pendingHolds()).toBe(0);
  });

  it("commits, recording the lost leg, when one leg is applied and the other refused", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("half"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    };
    // Committed long ago; alice's shard is a copy restored to before it
    // held anything of it, and alice has since spent her money.
    expect((await postTransfer(transfer)).status).toBe(201);
    await runInDurableObject(ownerStub(alice), (_instance: Shard, state) => {
      state.storage.sql.exec(
        "DELETE FROM entries WHERE transfer_id = ?",
        transfer.transferId,
      );
      state.storage.sql.exec(
        "UPDATE accounts SET balance = 0 WHERE account_id = ?",
        alice,
      );
    });
    await runInDurableObject(
      coordinatorStub(transfer.transferId),
      (_instance: Coordinator, state) => {
        state.storage.sql.exec(
          "DELETE FROM txns WHERE transfer_id = ?",
          transfer.transferId,
        );
      },
    );
    // Sent again: bob answers "applied", alice "insufficient funds".
    const again = await postTransfer(transfer);
    expect(again.status).toBe(201);
    await again.body?.cancel();
    const record = await txnOf(transfer.transferId);
    expect(record?.state).toBe("committed");
    expect(record?.failure?.code).toBe("transfer_not_prepared");
    expect(await balanceOf(bob)).toBe(40);
    expect(await pendingHolds()).toBe(0);
  });

  it("finishes a committing transfer whose leg the restore dropped", async () => {
    const { alice, bob } = await openAccounts();
    const transfer = {
      transferId: unique("dropped"),
      fromAccount: alice,
      toAccount: bob,
      amount: 40,
    };
    await recordOnly(transfer);
    expect(await decide(transfer)).toBe("committing");
    // bob's shard was restored to before its credit was prepared.
    await runInDurableObject(ownerStub(bob), (_instance: Shard, state) => {
      state.storage.sql.exec(
        "DELETE FROM holds WHERE transfer_id = ?",
        transfer.transferId,
      );
    });
    // The commit can never reach bob; the coordinator records that once
    // instead of repeating it for ever.
    expect(await decide(transfer)).toBe("committed");
    const record = await txnOf(transfer.transferId);
    expect(record?.failure?.code).toBe("transfer_not_prepared");
    expect(await balanceOf(alice)).toBe(FUNDING - 40);
    expect(await balanceOf(bob)).toBe(0);
    expect(await pendingHolds()).toBe(0);
  });
});
