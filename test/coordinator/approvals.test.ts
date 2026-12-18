/**
 * Transfers that wait for an operator's approval, in the coordinator
 * (src/coordinator/coordinator.ts): of approve, reject and expiry exactly
 * one takes effect, the money moves at most once, and a refused transfer's
 * holds are released. specs/approval.spock models the same protocol.
 * The routes are in test/routes/guard-rails.test.ts.
 */
import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  coordinatorFor,
  coordinatorOfApproval,
  validateApprovalId,
  type Coordinator,
  type ProposeOutcome,
} from "../../src/coordinator/coordinator";
import type { Result } from "../../src/core/errors";
import type { Account, TransferRequest } from "../../src/ledger/ledger";
import { auditAll, resetCluster } from "../support/cluster";
import {
  call,
  callJson,
  clockPast,
  unique,
  uniqueOnShard,
} from "../support/helpers";
import { runtimeNow } from "../support/clock";

beforeEach(resetCluster);

const REQUEST_ID = "approval-test";
const DAY_MS = 86_400_000;

async function balanceOf(accountId: string): Promise<number> {
  const response = await call(`/ledger/accounts/${accountId}`);
  expect(response.status).toBe(200);
  return (await response.json<Account>()).balance;
}

async function pendingHolds(): Promise<number> {
  return (await auditAll()).reduce((sum, audit) => sum + audit.pendingHolds, 0);
}

async function expectBalanced(): Promise<void> {
  const audits = await auditAll();
  expect(audits.every((audit) => audit.consistent)).toBe(true);
  expect(audits.reduce((sum, audit) => sum + audit.balanceSum, 0)).toBe(0);
}

/** A transfer of 60 from a funded account to an empty one, across shards. */
async function aTransfer(single = false): Promise<TransferRequest> {
  const bank = uniqueOnShard("bank", "shard-2");
  const from = uniqueOnShard("from", "shard-0");
  const to = uniqueOnShard("to", single ? "shard-0" : "shard-1");
  await (
    await callJson("PUT", `/ledger/accounts/${bank}`, { kind: "system" })
  ).body?.cancel();
  for (const user of [from, to]) {
    await (
      await callJson("PUT", `/ledger/accounts/${user}`, {})
    ).body?.cancel();
  }
  const funded = await callJson(
    "POST",
    "/ledger/transfers",
    { fromAccount: bank, toAccount: from, amount: 100 },
    { "idempotency-key": unique("fund") },
  );
  expect(funded.status).toBe(201);
  await funded.body?.cancel();
  return {
    transferId: unique("approve-me"),
    fromAccount: from,
    toAccount: to,
    amount: 60,
  };
}

function coordinator(transferId: string): DurableObjectStub<Coordinator> {
  return coordinatorFor(env, transferId);
}

async function propose(
  transfer: TransferRequest,
  ttlMs = DAY_MS,
): Promise<Result<ProposeOutcome>> {
  return coordinator(transfer.transferId).propose(transfer, REQUEST_ID, {
    client: "agent",
    ttlMs,
  });
}

async function pending(
  transfer: TransferRequest,
  ttlMs = DAY_MS,
): Promise<string> {
  const outcome = await propose(transfer, ttlMs);
  expect(outcome.ok && outcome.value.status).toBe("pending_approval");
  if (!outcome.ok || outcome.value.status !== "pending_approval") {
    throw new Error("not pending");
  }
  return outcome.value.approvalId;
}

async function decide(
  transfer: TransferRequest,
  approvalId: string,
  decision: "approve" | "reject",
): Promise<{ decided: boolean; status: string }> {
  const result = await coordinator(transfer.transferId).decideApproval(
    approvalId,
    decision,
    REQUEST_ID,
  );
  if (!result.ok) {
    throw new Error(result.error.code);
  }
  return {
    decided: result.value.decided,
    status: result.value.transfer.status,
  };
}

/** Runs the coordinator's alarm with this transfer due now. */
async function fireAlarm(transferId: string): Promise<void> {
  const stub = coordinator(transferId);
  await runInDurableObject(stub, (_instance: Coordinator, state) => {
    state.storage.sql.exec(
      "UPDATE txns SET due_at = 0 WHERE transfer_id = ?",
      transferId,
    );
  });
  await runDurableObjectAlarm(stub);
}

async function statusOf(transferId: string): Promise<string | undefined> {
  return (await coordinator(transferId).transferStatus(transferId))?.status;
}

describe("approval ids", () => {
  it("name the coordinator that holds them, and nothing else", async () => {
    const transfer = await aTransfer();
    const approvalId = await pending(transfer);
    expect(validateApprovalId(approvalId)).toBe(approvalId);
    expect(coordinatorOfApproval(env, approvalId).id.toString()).toBe(
      coordinator(transfer.transferId).id.toString(),
    );
    expect(approvalId).not.toContain(transfer.transferId);
    // An id past the pool names none: not_found, as for a change set or a
    // saga.
    expect(() =>
      coordinatorOfApproval(env, "apr_64_" + "0".repeat(24)),
    ).toThrow("no such approval");
    expect(() => validateApprovalId("apr_1_xyz")).toThrow();
    await decide(transfer, approvalId, "reject");
  });
});

describe("a transfer waiting for approval", () => {
  it("holds both legs and moves nothing until approved, then commits once", async () => {
    const transfer = await aTransfer();
    const approvalId = await pending(transfer);
    expect(await statusOf(transfer.transferId)).toBe("pending_approval");
    expect(await pendingHolds()).toBe(2);
    expect(await balanceOf(transfer.fromAccount)).toBe(100);

    // Neither the shards' in-doubt polls nor the alarm decide it.
    await fireAlarm(transfer.transferId);
    expect(await statusOf(transfer.transferId)).toBe("pending_approval");

    // A plain run of the same id joins it, and says it is in progress.
    const run = await coordinator(transfer.transferId).run(
      transfer,
      REQUEST_ID,
    );
    expect(run.ok ? "ok" : run.error.code).toBe("transfer_in_progress");

    expect(await decide(transfer, approvalId, "approve")).toEqual({
      decided: true,
      status: "committed",
    });
    expect(await balanceOf(transfer.fromAccount)).toBe(40);
    expect(await balanceOf(transfer.toAccount)).toBe(60);
    expect(await pendingHolds()).toBe(0);

    const replay = await propose(transfer);
    expect(replay.ok && replay.value).toMatchObject({
      status: "committed",
      replayed: true,
    });
    expect(await decide(transfer, approvalId, "approve")).toEqual({
      decided: false,
      status: "committed",
    });
    expect(await balanceOf(transfer.toAccount)).toBe(60);
    await expectBalanced();
  });

  it("is proposed once however many times it is sent", async () => {
    const transfer = await aTransfer();
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () => propose(transfer)),
    );
    const ids = new Set(
      outcomes.map((outcome) =>
        outcome.ok && outcome.value.status === "pending_approval"
          ? outcome.value.approvalId
          : JSON.stringify(outcome),
      ),
    );
    expect(ids.size).toBe(1);
    const listed = await coordinator(transfer.transferId).listApprovals();
    expect(
      listed.filter((one) => one.transferId === transfer.transferId),
    ).toHaveLength(1);
    await decide(transfer, [...ids][0] ?? "", "reject");
  });

  it("waits on one shard too: approvals take the coordinator's path", async () => {
    const transfer = await aTransfer(true);
    const approvalId = await pending(transfer);
    expect(await balanceOf(transfer.toAccount)).toBe(0);
    expect(await decide(transfer, approvalId, "approve")).toMatchObject({
      decided: true,
      status: "committed",
    });
    expect(await balanceOf(transfer.toAccount)).toBe(60);
  });

  it("releases its holds when rejected, and refuses the id after", async () => {
    const transfer = await aTransfer();
    const approvalId = await pending(transfer);
    expect(await decide(transfer, approvalId, "reject")).toMatchObject({
      decided: true,
    });
    await fireAlarm(transfer.transferId);
    expect(await statusOf(transfer.transferId)).toBe("rejected");
    expect(await pendingHolds()).toBe(0);
    expect(await balanceOf(transfer.fromAccount)).toBe(100);

    const retry = await propose(transfer);
    expect(retry.ok ? "ok" : retry.error.code).toBe("approval_refused");
    const run = await coordinator(transfer.transferId).run(
      transfer,
      REQUEST_ID,
    );
    expect(run.ok ? "ok" : run.error.code).toBe("approval_refused");
    expect(await decide(transfer, approvalId, "approve")).toMatchObject({
      decided: false,
      status: "rejected",
    });
    expect(await balanceOf(transfer.toAccount)).toBe(0);
    await expectBalanced();
  });

  it("expires at its time, through the alarm, releasing its holds", async () => {
    const transfer = await aTransfer();
    const approvalId = await pending(transfer, 1_000);
    await clockPast(runtimeNow() + 1_000);
    await fireAlarm(transfer.transferId);
    expect(await statusOf(transfer.transferId)).toBe("expired");
    await fireAlarm(transfer.transferId);
    expect(await pendingHolds()).toBe(0);
    expect(await balanceOf(transfer.fromAccount)).toBe(100);
    // An approve that comes too late changes nothing.
    expect(await decide(transfer, approvalId, "approve")).toMatchObject({
      decided: false,
      status: "expired",
    });
    expect(await balanceOf(transfer.toAccount)).toBe(0);
  });

  it("refuses an approve after the expiry even before the alarm ran", async () => {
    const transfer = await aTransfer();
    const approvalId = await pending(transfer, 1_000);
    await clockPast(runtimeNow() + 1_000);
    expect(await decide(transfer, approvalId, "approve")).toMatchObject({
      decided: false,
      status: "expired",
    });
    await fireAlarm(transfer.transferId);
    expect(await pendingHolds()).toBe(0);
    expect(await balanceOf(transfer.toAccount)).toBe(0);
  });

  it("takes exactly one of approve, reject and expiry when they race", async () => {
    for (let round = 0; round < 8; round += 1) {
      const transfer = await aTransfer();
      // Every other round, the approval is already past its expiry when
      // the decisions race the alarm.
      const expiring = round % 2 === 1;
      const approvalId = await pending(transfer, expiring ? 1_000 : DAY_MS);
      if (expiring) {
        await clockPast(runtimeNow() + 1_000);
      }
      const decision = async (choice: "approve" | "reject"): Promise<boolean> =>
        (await decide(transfer, approvalId, choice)).decided;
      const order: (() => Promise<boolean>)[] = [
        () => decision("approve"),
        () => decision("reject"),
        () => decision("approve"),
        async () => {
          await fireAlarm(transfer.transferId);
          return false;
        },
      ];
      // Each round starts them in another order.
      const rotated = [
        ...order.slice(round % order.length),
        ...order.slice(0, round % order.length),
      ];
      const results = await Promise.all(rotated.map((step) => step()));
      const decided = results.filter((result) => result);
      expect(decided.length).toBeLessThanOrEqual(1);
      await fireAlarm(transfer.transferId);
      await fireAlarm(transfer.transferId);
      const status = await statusOf(transfer.transferId);
      const moved = await balanceOf(transfer.toAccount);
      if (expiring) {
        expect(decided).toHaveLength(0);
        expect(status).toBe("expired");
      }
      if (status === "committed") {
        expect(decided).toHaveLength(1);
        expect(moved).toBe(60);
      } else {
        expect(["rejected", "expired"]).toContain(status);
        expect(moved).toBe(0);
      }
      expect(await pendingHolds()).toBe(0);
    }
    await expectBalanced();
  });

  it("survives a coordinator restart while it waits", async () => {
    const transfer = await aTransfer();
    const approvalId = await pending(transfer);
    await evictDurableObject(coordinator(transfer.transferId));
    expect(await statusOf(transfer.transferId)).toBe("pending_approval");
    expect(await decide(transfer, approvalId, "approve")).toMatchObject({
      decided: true,
      status: "committed",
    });
  });
});
