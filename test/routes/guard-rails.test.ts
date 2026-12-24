/**
 * The guard rails a client's policy gives an operator over an AI agent,
 * through the Worker: approvals of large transfers, spend and write
 * budgets, and short-lived tokens minted for sub-agents (docs/api.md,
 * "Guard rails for agents"). The coordinator's side of approvals, races
 * included, is in test/coordinator/approvals.test.ts; the Budget object's
 * windows in test/budget/budget.test.ts.
 */
import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { DEFAULT_CONFIG } from "../../src/core/config";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import worker from "../../src/index";
import { budgetFor, type Budget } from "../../src/budget/budget";
import type { Account } from "../../src/ledger/ledger";
import {
  clearChildCache,
  clientOfChildToken,
  listChildren,
  mintChild,
} from "../../src/worker/delegation";
import { clearClientCache, clientOfToken } from "../../src/worker/clients";
import { DomainError } from "../../src/core/errors";
import { clearSuspensionCache } from "../../src/worker/gate";
import { clearThrottled } from "../../src/worker/rate-limit";
import {
  fetchThrough,
  losingFirstCoordinatorAnswer,
  newChaosStats,
} from "../support/chaos";
import { auditAll } from "../support/cluster";
import { OTHER_CLIENT_ID } from "../support/client-records";
import {
  call,
  callAnonymous,
  callJson,
  envWith,
  unique,
  uniqueOnShard,
  type ErrorBody,
} from "../support/helpers";
import {
  runtimeNow,
  START_EARLY_TIMEOUT_MS,
  startEarlyInBudgetWindow,
} from "../support/clock";

type WorkerRequest = Parameters<typeof worker.fetch>[0];

// Budgets count in hour and day windows: every test here starts far
// enough from the end of one to stay inside it.
beforeEach(startEarlyInBudgetWindow, START_EARLY_TIMEOUT_MS);

afterEach(() => {
  clearChildCache();
  clearClientCache();
  clearSuspensionCache();
});

interface Client {
  readonly name: string;
  readonly token: string;
}

async function createClient(
  policy?: unknown,
  scope?: unknown,
): Promise<Client> {
  const name = unique("guard").toLowerCase().slice(0, 32);
  const response = await callJson("POST", "/admin/clients", {
    name,
    scope,
    policy,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return { name, token: (await response.json<{ token: string }>()).token };
}

function as(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return callAnonymous(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function transferAs(
  token: string,
  transferId: string,
  fromAccount: string,
  toAccount: string,
  amount: number,
): Promise<Response> {
  return as(
    token,
    "POST",
    "/ledger/transfers",
    { fromAccount, toAccount, amount },
    { "idempotency-key": transferId },
  );
}

async function balanceOf(accountId: string): Promise<number> {
  const response = await call(`/ledger/accounts/${accountId}`);
  expect(response.status).toBe(200);
  return (await response.json<Account>()).balance;
}

/** A funded user account and an empty one, on different shards. */
async function accounts(
  funding = 1_000,
): Promise<{ from: string; to: string }> {
  const bank = uniqueOnShard("bank", "shard-2");
  const from = uniqueOnShard("from", "shard-0");
  const to = uniqueOnShard("to", "shard-1");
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
    { fromAccount: bank, toAccount: from, amount: funding },
    { "idempotency-key": unique("fund") },
  );
  expect(funded.status).toBe(201);
  await funded.body?.cancel();
  return { from, to };
}

async function pendingHolds(): Promise<number> {
  return (await auditAll()).reduce((sum, audit) => sum + audit.pendingHolds, 0);
}

interface Pending {
  status: string;
  approvalId: string;
  transferId: string;
  expiresAt: number;
}

interface Decision {
  decided: boolean;
  transfer: { status: string; transferId: string };
}

describe("approvals", () => {
  const POLICY = { approval: { transferOverMinor: 100 } };

  it("refuses an approval in maintenance mode, moving nothing; a rejection still goes", async () => {
    const agent = await createClient(POLICY);
    const { from, to } = await accounts();
    const proposed = await transferAs(agent.token, unique("ro"), from, to, 500);
    expect(proposed.status).toBe(202);
    const pending = await proposed.json<Pending>();
    const set = await callJson("PUT", "/admin/config", {
      ...DEFAULT_CONFIG,
      readOnly: true,
    });
    expect(set.status).toBe(200);
    await set.body?.cancel();
    try {
      const refused = await call(
        `/admin/approvals/${pending.approvalId}/approve`,
        { method: "POST" },
      );
      expect(refused.status).toBe(503);
      expect((await refused.json<ErrorBody>()).error).toBe("read_only");
      expect(await balanceOf(from)).toBe(1_000);
      expect(await balanceOf(to)).toBe(0);
      const rejected = await call(
        `/admin/approvals/${pending.approvalId}/reject`,
        { method: "POST" },
      );
      expect(rejected.status).toBe(200);
      expect(await rejected.json<Decision>()).toMatchObject({
        decided: true,
      });
    } finally {
      const back = await callJson("PUT", "/admin/config", DEFAULT_CONFIG);
      await back.body?.cancel();
    }
    expect(await balanceOf(from)).toBe(1_000);
  });

  it("holds a large transfer for approval, and commits it once approved", async () => {
    const agent = await createClient(POLICY);
    const { from, to } = await accounts();
    const transferId = unique("big");

    const proposed = await transferAs(agent.token, transferId, from, to, 500);
    expect(proposed.status).toBe(202);
    const pending = await proposed.json<Pending>();
    expect(pending).toMatchObject({ status: "pending_approval", transferId });
    expect(pending.approvalId).toMatch(/^apr_\d+_[0-9a-f]{24}$/);
    expect(pending.expiresAt).toBeGreaterThan(runtimeNow() + 86_000_000);
    // Held, not moved: the balance shows it, and the holds are there.
    expect(await balanceOf(from)).toBe(1_000);
    expect(await pendingHolds()).toBeGreaterThan(0);

    // A retry with the same key answers the same, proposing nothing new.
    const again = await transferAs(agent.token, transferId, from, to, 500);
    expect(again.status).toBe(202);
    expect(await again.json<Pending>()).toEqual(pending);

    const status = await as(
      agent.token,
      "GET",
      `/ledger/transfers/${transferId}`,
    );
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      transferId,
      status: "pending_approval",
      approvalId: pending.approvalId,
      client: agent.name,
      amount: 500,
    });

    const listed = await call("/admin/approvals");
    expect(listed.status).toBe(200);
    const { approvals } = await listed.json<{
      approvals: { approvalId: string }[];
    }>();
    expect(approvals.map((one) => one.approvalId)).toContain(
      pending.approvalId,
    );

    const approved = await call(
      `/admin/approvals/${pending.approvalId}/approve`,
      { method: "POST" },
    );
    expect(approved.status).toBe(200);
    expect(await approved.json<Decision>()).toMatchObject({
      decided: true,
      transfer: { status: "committed", transferId },
    });
    expect(await balanceOf(from)).toBe(500);
    expect(await balanceOf(to)).toBe(500);

    // A second approve changes nothing; a reject is too late.
    for (const action of ["approve", "reject"]) {
      const late = await call(
        `/admin/approvals/${pending.approvalId}/${action}`,
        { method: "POST" },
      );
      expect(await late.json<Decision>()).toMatchObject({
        decided: false,
        transfer: { status: "committed" },
      });
    }
    // The agent's retry now answers the transfer, replayed.
    const replay = await transferAs(agent.token, transferId, from, to, 500);
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    await replay.body?.cancel();
    expect(await balanceOf(from)).toBe(500);
    expect(await pendingHolds()).toBe(0);
  });

  it("releases the money of a rejected transfer and refuses its retries", async () => {
    const agent = await createClient(POLICY);
    const { from, to } = await accounts();
    const transferId = unique("rejected");
    const pending = await (
      await transferAs(agent.token, transferId, from, to, 700)
    ).json<Pending>();

    const rejected = await call(
      `/admin/approvals/${pending.approvalId}/reject`,
      { method: "POST" },
    );
    expect(await rejected.json<Decision>()).toMatchObject({
      decided: true,
      transfer: { status: "rejected" },
    });
    expect(await pendingHolds()).toBe(0);
    expect(await balanceOf(from)).toBe(1_000);
    expect(await balanceOf(to)).toBe(0);

    const retry = await transferAs(agent.token, transferId, from, to, 700);
    expect(retry.status).toBe(409);
    expect(await retry.json<ErrorBody>()).toMatchObject({
      error: "approval_refused",
      retryable: false,
    });
    const approve = await call(
      `/admin/approvals/${pending.approvalId}/approve`,
      { method: "POST" },
    );
    expect(await approve.json<Decision>()).toMatchObject({ decided: false });
    expect(await balanceOf(to)).toBe(0);
  });

  it("lets small transfers, and transfers from other accounts, through", async () => {
    const agent = await createClient({
      approval: { transferOverMinor: 100, accounts: ["guarded:"] },
    });
    const { from, to } = await accounts();
    const small = await transferAs(agent.token, unique("small"), from, to, 100);
    expect(small.status).toBe(201);
    await small.body?.cancel();
    // `from` is not under "guarded", so no approval either.
    const large = await transferAs(agent.token, unique("large"), from, to, 500);
    expect(large.status).toBe(201);
    await large.body?.cancel();
  });

  it("refuses a data token on the approval routes", async () => {
    const agent = await createClient(POLICY);
    const { from, to } = await accounts();
    const pending = await (
      await transferAs(agent.token, unique("self"), from, to, 300)
    ).json<Pending>();
    for (const token of [agent.token, env.API_TOKEN]) {
      const response = await as(
        token,
        "POST",
        `/admin/approvals/${pending.approvalId}/approve`,
      );
      expect(response.status).toBe(401);
      await response.body?.cancel();
      const list = await as(token, "GET", "/admin/approvals");
      expect(list.status).toBe(401);
      await list.body?.cancel();
    }
    const status = await as(
      agent.token,
      "GET",
      `/ledger/transfers/${pending.transferId}`,
    );
    expect(await status.json()).toMatchObject({ status: "pending_approval" });
    const rejected = await call(
      `/admin/approvals/${pending.approvalId}/reject`,
      { method: "POST" },
    );
    await rejected.body?.cancel();
  });

  it("answers 404 for an unknown or malformed approval id", async () => {
    for (const id of [
      "apr_3_" + "0".repeat(24),
      "apr_999_" + "0".repeat(24),
      "nope",
    ]) {
      const response = await call(`/admin/approvals/${id}/approve`, {
        method: "POST",
      });
      expect(response.status).toBe(404);
      await response.body?.cancel();
    }
  });

  it("answers the status of a coordinated transfer, within the token's accounts only", async () => {
    const { from, to } = await accounts();
    const transferId = unique("seen");
    const done = await callJson(
      "POST",
      "/ledger/transfers",
      { fromAccount: from, toAccount: to, amount: 10 },
      { "idempotency-key": transferId },
    );
    expect(done.status).toBe(201);
    await done.body?.cancel();
    const status = await call(`/ledger/transfers/${transferId}`);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      transferId,
      status: "committed",
      approvalId: null,
    });

    const unknown = await call(`/ledger/transfers/${unique("never")}`);
    expect(unknown.status).toBe(404);
    await unknown.body?.cancel();

    const other = await createClient(undefined, {
      ledger: "read",
      accounts: ["elsewhere:"],
    });
    const refused = await as(
      other.token,
      "GET",
      `/ledger/transfers/${transferId}`,
    );
    expect(refused.status).toBe(403);
    await refused.body?.cancel();
  });
});

describe("approvals over MCP", () => {
  it("answers a held transfer and its status through the tools", async () => {
    const agent = await createClient({ approval: { transferOverMinor: 100 } });
    const { from, to } = await accounts();
    const transferId = unique("mcp-held");
    const callTool = async (
      name: string,
      args: Record<string, unknown>,
    ): Promise<{
      isError?: boolean;
      structuredContent: Record<string, unknown>;
    }> => {
      const response = await callAnonymous("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${agent.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      return (
        await response.json<{
          result: {
            isError?: boolean;
            structuredContent: Record<string, unknown>;
          };
        }>()
      ).result;
    };
    const held = await callTool("ledger_transfer", {
      transfer_id: transferId,
      from_account: from,
      to_account: to,
      amount: 400,
    });
    expect(held.isError).not.toBe(true);
    expect(held.structuredContent).toMatchObject({
      status: "pending_approval",
      transferId,
    });
    const status = await callTool("transfer_status", {
      transfer_id: transferId,
    });
    expect(status.structuredContent).toMatchObject({
      status: "pending_approval",
      approvalId: held.structuredContent["approvalId"],
    });
    const rejected = await call(
      `/admin/approvals/${String(held.structuredContent["approvalId"])}/reject`,
      { method: "POST" },
    );
    expect(rejected.status).toBe(200);
    await rejected.body?.cancel();
    const refused = await callTool("ledger_transfer", {
      transfer_id: transferId,
      from_account: from,
      to_account: to,
      amount: 400,
    });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent["error"]).toBe("approval_refused");
  });
});

describe("budgets", () => {
  it("refuses a transfer over the day's budget with Retry-After, and counts a retry once", async () => {
    const agent = await createClient({ budget: { transferMinorPerDay: 300 } });
    const { from, to } = await accounts();
    const first = unique("spend");
    const ok = await transferAs(agent.token, first, from, to, 200);
    expect(ok.status).toBe(201);
    await ok.body?.cancel();
    // The retry is not counted again.
    const replay = await transferAs(agent.token, first, from, to, 200);
    expect(replay.status).toBe(200);
    await replay.body?.cancel();

    const over = await transferAs(agent.token, unique("over"), from, to, 101);
    expect(over.status).toBe(429);
    const retryAfter = Number(over.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(86_400);
    expect(await over.json<ErrorBody>()).toMatchObject({
      error: "budget_exceeded",
      retryable: true,
    });
    expect(await balanceOf(to)).toBe(200);

    const fits = await transferAs(agent.token, unique("fits"), from, to, 100);
    expect(fits.status).toBe(201);
    await fits.body?.cancel();

    const who = await (
      await as(agent.token, "GET", "/whoami")
    ).json<{
      budget: { client: { transfer: { used: number; remaining: number } } };
    }>();
    expect(who.budget.client.transfer).toMatchObject({
      limit: 300,
      used: 300,
      remaining: 0,
    });
  });

  it("keeps the count of a transfer whose own first send committed and lost its answer", async () => {
    const agent = await createClient({ budget: { transferMinorPerDay: 300 } });
    const { from, to } = await accounts();
    // The coordinator's first run commits, then its answer is lost: the
    // Worker's retry finds the transfer done and answers it replayed.
    const stats = newChaosStats();
    const response = await fetchThrough(
      losingFirstCoordinatorAnswer(stats),
      agent.token,
      "/ledger/transfers",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": unique("lost"),
        },
        body: JSON.stringify({ fromAccount: from, toAccount: to, amount: 200 }),
      },
    );
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    await response.body?.cancel();
    expect([stats.calls, stats.droppedResponses]).toEqual([2, 1]);
    expect(await balanceOf(to)).toBe(200);
    const who = await (
      await as(agent.token, "GET", "/whoami")
    ).json<{
      budget: { client: { transfer: { used: number } } };
    }>();
    expect(who.budget.client.transfer.used).toBe(200);
    const over = await transferAs(agent.token, unique("over"), from, to, 101);
    expect(over.status).toBe(429);
    await over.body?.cancel();
  });

  it("counts a transfer id used again between other accounts, or for another amount", async () => {
    const agent = await createClient({ budget: { transferMinorPerDay: 300 } });
    const { from, to } = await accounts();
    // Two accounts of one shard: a transfer between them runs there, and
    // that shard has not seen the id.
    const other = {
      from: uniqueOnShard("from", "shard-2"),
      to: uniqueOnShard("to", "shard-2"),
    };
    const bank = uniqueOnShard("bank", "shard-2");
    await (
      await callJson("PUT", `/ledger/accounts/${bank}`, { kind: "system" })
    ).body?.cancel();
    for (const user of [other.from, other.to]) {
      await (
        await callJson("PUT", `/ledger/accounts/${user}`, {})
      ).body?.cancel();
    }
    const funded = await callJson(
      "POST",
      "/ledger/transfers",
      { fromAccount: bank, toAccount: other.from, amount: 1_000 },
      { "idempotency-key": unique("fund") },
    );
    expect(funded.status).toBe(201);
    await funded.body?.cancel();
    const id = unique("reused");
    const small = await transferAs(agent.token, id, from, to, 1);
    expect(small.status).toBe(201);
    await small.body?.cancel();
    // The ledger remembers an id per account: between two other accounts
    // it is a new transfer, which must not ride on the first one's count.
    const large = await transferAs(agent.token, id, other.from, other.to, 400);
    expect(large.status).toBe(429);
    await large.body?.cancel();
    expect(await balanceOf(other.to)).toBe(0);
    const fits = await transferAs(agent.token, id, other.from, other.to, 299);
    expect(fits.status).toBe(201);
    await fits.body?.cancel();
    // The same id and accounts for another amount moves nothing (the
    // ledger refuses it), and is given back.
    const changed = await transferAs(agent.token, id, from, to, 2);
    expect(changed.status).toBeGreaterThanOrEqual(400);
    await changed.body?.cancel();
    const who = await (
      await as(agent.token, "GET", "/whoami")
    ).json<{
      budget: { client: { transfer: { used: number } } };
    }>();
    expect(who.budget.client.transfer.used).toBe(300);
  });

  it("gives back a transfer that moved nothing", async () => {
    const agent = await createClient({ budget: { transferMinorPerDay: 300 } });
    const { from, to } = await accounts(100);
    const poor = await transferAs(agent.token, unique("poor"), from, to, 250);
    expect(poor.status).toBe(422);
    await poor.body?.cancel();
    const missing = await transferAs(
      agent.token,
      unique("missing"),
      from,
      // On another shard than `from`: the coordinator's path, every time.
      uniqueOnShard("nobody", "shard-1"),
      250,
    );
    expect(missing.status).toBe(422);
    await missing.body?.cancel();
    const who = await (
      await as(agent.token, "GET", "/whoami")
    ).json<{
      budget: { client: { transfer: { used: number } } };
    }>();
    expect(who.budget.client.transfer.used).toBe(0);
  });

  it("counts writes per hour, gives back refused ones, and counts MCP writes too", async () => {
    const agent = await createClient({ budget: { writesPerHour: 3 } });
    const key = unique("budget-key");
    const write = (body: string): Promise<Response> =>
      callAnonymous(`/kv/${key}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${agent.token}` },
        body,
      });
    const first = await write("a");
    expect(first.status).toBe(201);
    await first.body?.cancel();
    // A refused write (a key too long) is given back.
    const bad = await callAnonymous(`/kv/${"k".repeat(600)}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${agent.token}` },
      body: "x",
    });
    expect(bad.status).toBe(400);
    await bad.body?.cancel();
    // Reads are not counted.
    for (let read = 0; read < 3; read += 1) {
      const got = await callAnonymous(`/kv/${key}`, {
        headers: { authorization: `Bearer ${agent.token}` },
      });
      expect(got.status).toBe(200);
      await got.body?.cancel();
    }
    const second = await write("b");
    expect(second.ok).toBe(true);
    await second.body?.cancel();
    // The MCP tool is the third write.
    const mcp = await callAnonymous("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${agent.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "kv_put", arguments: { key, value: "c" } },
      }),
    });
    const result = await mcp.json<{
      result: { isError?: boolean };
    }>();
    expect(result.result.isError).not.toBe(true);

    const over = await write("d");
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeLessThanOrEqual(3_600);
    expect((await over.json<ErrorBody>()).error).toBe("budget_exceeded");
    const viaMcp = await callAnonymous("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${agent.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "kv_put", arguments: { key, value: "e" } },
      }),
    });
    const refused = await viaMcp.json<{
      result: { isError?: boolean; structuredContent: { error: string } };
    }>();
    expect(refused.result.isError).toBe(true);
    expect(refused.result.structuredContent.error).toBe("budget_exceeded");
  });

  it("fails closed for a budgeted client, never reserves for one without a budget, and never calls one for API_TOKEN", async () => {
    const budgeted = await createClient({ budget: { writesPerHour: 100 } });
    const free = await createClient();
    // Each Budget object call, by method name. A budgeted client's object
    // is unreachable; the other's answers only the cached path's two calls.
    const calls: string[] = [];
    let reachable = false;
    const stub = new Proxy(
      {},
      {
        get: (_target, method) =>
          typeof method !== "string" || method === "then"
            ? undefined
            : (..._args: unknown[]) => {
                calls.push(method);
                if (!reachable) {
                  return Promise.reject(new Error("budget object unreachable"));
                }
                if (method === "gateSuspension") {
                  return Promise.resolve(null);
                }
                if (method === "gateRecord") {
                  return Promise.resolve(undefined);
                }
                return Promise.reject(new Error(`unexpected ${method}`));
              },
      },
    );
    const BUDGET = {
      getByName: () => stub,
      idFromName: () => {
        throw new Error("budget object addressed by id");
      },
      get: () => stub,
      jurisdiction: () => BUDGET,
    };
    const send = async (
      token: string,
    ): Promise<{ response: Response; ctx: ExecutionContext }> => {
      const request: WorkerRequest = new Request(
        `https://stratadb.test/kv/${unique("closed")}`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${token}` },
          body: "v",
        },
      );
      const ctx = createExecutionContext();
      return {
        response: await worker.fetch(request, envWith({ BUDGET }), ctx),
        ctx,
      };
    };
    clearSuspensionCache();
    const refused = await send(budgeted.token);
    expect(refused.response.status).toBe(503);
    expect((await refused.response.json<ErrorBody>()).error).toBe(
      "unavailable",
    );
    expect(calls).toEqual(["gateAdmit"]);

    // A client without a budget reserves nothing: its write asks only for
    // the suspension answer (cached per isolate), and hands its entry to
    // waitUntil, which nothing in the response waits for.
    calls.length = 0;
    reachable = true;
    const first = await send(free.token);
    expect(first.response.status).toBe(201);
    await first.response.body?.cancel();
    await waitOnExecutionContext(first.ctx);
    expect(calls).toEqual(["gateSuspension", "gateRecord"]);
    // With the answer cached, only the entry.
    calls.length = 0;
    const second = await send(free.token);
    expect(second.response.status).toBe(201);
    await second.response.body?.cancel();
    await waitOnExecutionContext(second.ctx);
    expect(calls).toEqual(["gateRecord"]);
    // And when its object is unreachable it fails open, entry dropped.
    clearSuspensionCache();
    calls.length = 0;
    reachable = false;
    const open = await send(free.token);
    expect(open.response.status).toBe(201);
    await open.response.body?.cancel();
    await waitOnExecutionContext(open.ctx);
    expect(calls).toEqual(["gateSuspension", "gateRecord"]);

    // The shared API_TOKEN has no gate, and never calls one.
    calls.length = 0;
    const allowed = await send(env.API_TOKEN);
    expect(allowed.response.status).toBe(201);
    await allowed.response.body?.cancel();
    await waitOnExecutionContext(allowed.ctx);
    expect(calls).toEqual([]);
  });

  it("keeps a window's count in the Budget object of the client", async () => {
    const agent = await createClient({ budget: { writesPerHour: 10 } });
    const response = await callAnonymous(`/kv/${unique("counted")}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${agent.token}` },
      body: "v",
    });
    expect(response.status).toBe(201);
    await response.body?.cancel();
    const [usage] = await budgetFor(env, agent.name).usage(["write"]);
    expect(usage?.used).toBe(1);
    await runInDurableObject(
      budgetFor(env, agent.name),
      (_instance: Budget, state) => {
        const rows = state.storage.sql
          .exec<{ used: number }>(
            "SELECT used FROM windows WHERE kind = 'write'",
          )
          .toArray();
        expect(rows).toEqual([{ used: 1 }]);
      },
    );
  });

  it("keeps the count when the client is deleted and created again", async () => {
    const policy = { budget: { writesPerHour: 1 } };
    const agent = await createClient(policy);
    const write = async (token: string): Promise<number> => {
      const response = await callAnonymous(`/kv/${unique("again")}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}` },
        body: "v",
      });
      await response.body?.cancel();
      return response.status;
    };
    expect(await write(agent.token)).toBe(201);
    const deleted = await call(`/admin/clients/${agent.name}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBeLessThan(300);
    await deleted.body?.cancel();
    clearClientCache();
    const made = await callJson("POST", "/admin/clients", {
      name: agent.name,
      policy,
    });
    expect(made.status).toBe(201);
    const { token } = await made.json<{ token: string }>();
    expect(await write(token)).toBe(429);
  });
});

interface Minted {
  token: string;
  id: string;
  expiresAt: number;
  scope: { keys: string[] | null; ledger: string; accounts: string[] | null };
  delegatedFrom: string;
}

describe("tokens for sub-agents", () => {
  const DELEGATING = { delegation: true };

  async function mint(token: string, body: unknown): Promise<Response> {
    return as(token, "POST", "/tokens", body);
  }

  it("mints a narrower token that authenticates as its client until revoked", async () => {
    const parent = await createClient(DELEGATING, {
      keys: ["team/"],
      ledger: "write",
    });
    const response = await mint(parent.token, {
      label: "researcher",
      ttlSeconds: 600,
      scope: { keys: ["team/research/"], ledger: "read" },
    });
    expect(response.status).toBe(201);
    const minted = await response.json<Minted>();
    expect(minted.token).toMatch(/^sdbt_/);
    expect(minted.delegatedFrom).toBe(parent.name);
    expect(minted.scope).toMatchObject({
      keys: ["team/research/"],
      ledger: "read",
    });

    const who = await (
      await as(minted.token, "GET", "/whoami")
    ).json<{
      client: string;
      auth: string;
      delegatedFrom: string;
      expiresAt: number;
      policy: { delegation: boolean };
    }>();
    expect(who).toMatchObject({
      client: parent.name,
      auth: "delegated-token",
      delegatedFrom: parent.name,
      expiresAt: minted.expiresAt,
      policy: { delegation: false },
    });

    const inside = await as(minted.token, "PUT", "/kv/team/research/x", "v");
    expect(inside.status).toBe(201);
    await inside.body?.cancel();
    const outside = await callAnonymous("/kv/team/other", {
      method: "PUT",
      headers: { authorization: `Bearer ${minted.token}` },
      body: "v",
    });
    expect(outside.status).toBe(403);
    await outside.body?.cancel();

    // No chains: a minted token mints, lists and revokes nothing.
    const chained = await mint(minted.token, {});
    expect(chained.status).toBe(403);
    await chained.body?.cancel();
    const list = await as(minted.token, "GET", "/tokens");
    expect(list.status).toBe(403);
    await list.body?.cancel();

    const listed = await (
      await as(parent.token, "GET", "/tokens")
    ).json<{
      tokens: { id: string }[];
    }>();
    expect(listed.tokens.map((one) => one.id)).toEqual([minted.id]);
    expect(JSON.stringify(listed)).not.toContain(minted.token.slice(-43));

    const revoked = await as(parent.token, "DELETE", `/tokens/${minted.id}`);
    expect(revoked.status).toBe(204);
    clearChildCache();
    const after = await as(minted.token, "GET", "/whoami");
    expect(after.status).toBe(401);
    await after.body?.cancel();
    const again = await as(parent.token, "DELETE", `/tokens/${minted.id}`);
    expect(again.status).toBe(204);
  });

  it("counts one request once against a throttled address, though it looks up two records", async () => {
    const parent = await createClient(DELEGATING);
    const response = await mint(parent.token, {});
    expect(response.status).toBe(201);
    const minted = await response.json<Minted>();
    let counted = 0;
    let allow = false;
    const limited = envWith({
      RATE_LIMITER: {
        limit: ({ key }: { key: string }) => {
          counted += key.startsWith("client:") ? 0 : 1;
          return Promise.resolve({ success: allow });
        },
      },
    });
    const ask = async (token: string): Promise<number> => {
      const answer = await fetchThrough(limited, token, "/whoami", {
        headers: { "cf-connecting-ip": "203.0.113.77" },
      });
      await answer.body?.cancel();
      return answer.status;
    };
    clearThrottled();
    // A refused guess puts the address over its limit.
    expect(await ask("not-a-token")).toBe(429);
    clearChildCache();
    clearClientCache();
    counted = 0;
    allow = true;
    expect(await ask(minted.token)).toBe(200);
    expect(counted).toBe(1);
  });

  it("keeps a live minted token's record however many made-up ones are sent", async () => {
    const parent = await createClient(DELEGATING, { keys: ["team/"] });
    const minted = await (
      await mint(parent.token, { ttlSeconds: 600, scope: { keys: ["team/"] } })
    ).json<Minted>();
    clearChildCache();
    expect(await clientOfChildToken(env, minted.token)).not.toBeNull();
    const secret = "A".repeat(43);
    const fakes = Array.from(
      { length: 1_001 },
      (_, index) =>
        `sdbt_${parent.name}_${index.toString(16).padStart(16, "0")}_${secret}`,
    );
    for (const fake of fakes) {
      // semguard: -typescript/no-await-in-loop -- one miss after another, in order
      expect(await clientOfChildToken(env, fake)).toBeNull();
    }
    let lookups = 0;
    const counted = async () => {
      lookups += 1;
    };
    expect(await clientOfChildToken(env, minted.token, counted)).not.toBeNull();
    expect(lookups).toBe(0);
    // A made-up one seen already is answered from memory too: no lookup.
    expect(
      await clientOfChildToken(env, fakes[1_000] ?? "", counted),
    ).toBeNull();
    expect(lookups).toBe(0);
  });

  it("binds a minted token to the record the request authenticated with", async () => {
    const parent = await createClient(DELEGATING, { keys: ["team/"] });
    const caller = await clientOfToken(env, parent.token);
    expect(caller).not.toBeNull();
    if (caller === null) {
      return;
    }
    // A request that authenticated with a record since deleted and
    // created again under the same name, in the same millisecond: the
    // child must be bound to the record it presented (its id), so it
    // works under neither.
    const minted = await mintChild(
      env,
      {
        name: parent.name,
        scope: caller.scope,
        policy: caller.policy,
        id: OTHER_CLIENT_ID,
        createdAt: caller.createdAt,
      },
      { ttlSeconds: 600 },
    );
    clearChildCache();
    expect(await clientOfChildToken(env, minted.token)).toBeNull();
    await expect(
      mintChild(
        env,
        {
          name: parent.name,
          scope: caller.scope,
          policy: caller.policy,
          id: null,
          createdAt: null,
        },
        { ttlSeconds: 600 },
      ),
    ).rejects.toThrow(DomainError);
  });

  it("neither lists nor counts a token an earlier record of the name minted", async () => {
    const parent = await createClient(DELEGATING, { keys: ["team/"] });
    const caller = await clientOfToken(env, parent.token);
    expect(caller).not.toBeNull();
    if (caller === null) {
      return;
    }
    // Left behind by a client deleted under this name, its revocation
    // unfinished, created in the same millisecond: not this record's.
    const stale = await mintChild(
      env,
      {
        name: parent.name,
        scope: caller.scope,
        policy: caller.policy,
        id: OTHER_CLIENT_ID,
        createdAt: caller.createdAt,
      },
      { ttlSeconds: 600 },
    );
    const listed = await as(parent.token, "GET", "/tokens");
    expect(listed.status).toBe(200);
    const { tokens } = await listed.json<{
      tokens: { id: string; parentCreatedAt?: number }[];
    }>();
    expect(tokens.map((token) => token.id)).not.toContain(stale.id);
    expect(
      (
        await listChildren(env, parent.name, {
          id: caller.id,
          createdAt: caller.createdAt,
        })
      ).map((child) => child.id),
    ).not.toContain(stale.id);
    const all = await listChildren(env, parent.name);
    expect(all.map((child) => child.id)).toContain(stale.id);
    expect(
      all.every(
        (child) =>
          !("parentCreatedAt" in child) && !("parentClientId" in child),
      ),
    ).toBe(true);
  });

  it("refuses a scope or budget wider than its own", async () => {
    const parent = await createClient(
      { delegation: true, budget: { writesPerHour: 10 } },
      { keys: ["team/"], ledger: "read", accounts: ["acct:"] },
    );
    for (const scope of [
      { keys: ["other/"] },
      { keys: ["tea"] },
      { ledger: "write" },
      { accounts: ["other:"] },
      { accounts: null },
      { keys: null },
    ]) {
      const response = await mint(parent.token, { scope });
      expect(response.status, JSON.stringify(scope)).toBe(403);
      expect((await response.json<ErrorBody>()).error).toBe("forbidden");
    }
    const wider = await mint(parent.token, { budget: { writesPerHour: 11 } });
    expect(wider.status).toBe(403);
    await wider.body?.cancel();
    for (const ttlSeconds of [59, 86_401, 1.5]) {
      const response = await mint(parent.token, { ttlSeconds });
      expect(response.status).toBe(400);
      await response.body?.cancel();
    }
    const narrower = await mint(parent.token, {
      scope: { keys: ["team/a/"], accounts: ["acct:x:"] },
      budget: { writesPerHour: 5 },
    });
    expect(narrower.status).toBe(201);
    await narrower.body?.cancel();
  });

  it("refuses to mint without delegation in the policy", async () => {
    const plain = await createClient();
    const response = await mint(plain.token, {});
    expect(response.status).toBe(403);
    await response.body?.cancel();
    const api = await mint(env.API_TOKEN, {});
    expect(api.status).toBe(403);
    await api.body?.cancel();
  });

  it("refuses a token past its expiry", async () => {
    const parent = await createClient(DELEGATING);
    const minted = await (
      await mint(parent.token, { ttlSeconds: 60 })
    ).json<Minted>();
    const key = `token:${parent.name}:${minted.id}`;
    const stored = await env.CONFIG.getWithMetadata<Record<string, unknown>>(
      key,
      "json",
    );
    expect(stored.value).not.toBeNull();
    // As if its time had come: KV deletes it a minute later.
    await env.CONFIG.put(
      key,
      JSON.stringify({ ...stored.value, expiresAt: runtimeNow() - 1 }),
    );
    clearChildCache();
    const response = await as(minted.token, "GET", "/whoami");
    expect(response.status).toBe(401);
    await response.body?.cancel();
  });

  it("revokes every minted token with its client, and with a client created again", async () => {
    const parent = await createClient(DELEGATING);
    const minted = await (await mint(parent.token, {})).json<Minted>();
    const whoami = await as(minted.token, "GET", "/whoami");
    expect(whoami.status).toBe(200);
    await whoami.body?.cancel();
    const key = `token:${parent.name}:${minted.id}`;
    const record = await env.CONFIG.get(key);
    expect(record).not.toBeNull();

    const deleted = await call(`/admin/clients/${parent.name}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(204);
    expect(await env.CONFIG.get(key)).toBeNull();
    clearChildCache();
    clearClientCache();
    const after = await as(minted.token, "GET", "/whoami");
    expect(after.status).toBe(401);
    await after.body?.cancel();

    // Created again under the same name, the client is another one: a
    // token minted under the first stays dead even were its record left.
    const recreated = await callJson("POST", "/admin/clients", {
      name: parent.name,
      policy: DELEGATING,
    });
    expect(recreated.status).toBe(201);
    await recreated.body?.cancel();
    await env.CONFIG.put(key, record ?? "");
    clearChildCache();
    clearClientCache();
    const stale = await as(minted.token, "GET", "/whoami");
    expect(stale.status).toBe(401);
    await stale.body?.cancel();
    await env.CONFIG.delete(key);
  });

  it("counts a minted token's writes against its own budget and its client's", async () => {
    const parent = await createClient({
      delegation: true,
      budget: { writesPerHour: 5 },
    });
    const minted = await (
      await mint(parent.token, { budget: { writesPerHour: 1 } })
    ).json<Minted>();
    const write = (token: string): Promise<Response> =>
      callAnonymous(`/kv/${unique("child")}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}` },
        body: "v",
      });
    const first = await write(minted.token);
    expect(first.status).toBe(201);
    await first.body?.cancel();
    const second = await write(minted.token);
    expect(second.status).toBe(429);
    await second.body?.cancel();
    const who = await (
      await as(parent.token, "GET", "/whoami")
    ).json<{
      budget: { client: { write: { used: number } } };
    }>();
    // The mint was the parent's write, the child's one write the other.
    expect(who.budget.client.write.used).toBe(2);
  });

  it("offers the token tools over MCP", async () => {
    const parent = await createClient(DELEGATING);
    const rpc = async (
      name: string,
      args: Record<string, unknown>,
    ): Promise<{
      isError?: boolean;
      structuredContent: Record<string, unknown>;
    }> => {
      const response = await callAnonymous("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${parent.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      return (
        await response.json<{
          result: {
            isError?: boolean;
            structuredContent: Record<string, unknown>;
          };
        }>()
      ).result;
    };
    const minted = await rpc("token_mint", { label: "mcp", ttl_seconds: 120 });
    expect(minted.isError, JSON.stringify(minted)).not.toBe(true);
    const id = minted.structuredContent["id"];
    expect(typeof minted.structuredContent["token"]).toBe("string");
    const listed = await rpc("token_list", {});
    expect(JSON.stringify(listed.structuredContent)).toContain(String(id));
    const revoked = await rpc("token_revoke", { id });
    expect(revoked.isError).not.toBe(true);
    const empty = await rpc("token_list", {});
    expect(empty.structuredContent).toEqual({ tokens: [] });
  });
});

describe("guard rails and dry runs, leases and queues", () => {
  const DRY = { "x-stratadb-dry-run": "true" };

  it("reports a transfer that would wait for approval, proposing nothing and spending no budget", async () => {
    const agent = await createClient({
      approval: { transferOverMinor: 100 },
      budget: { transferMinorPerDay: 1_000 },
    });
    const { from, to } = await accounts();
    const transferId = unique("dry-held");
    const response = await as(
      agent.token,
      "POST",
      "/ledger/transfers",
      { fromAccount: from, toAccount: to, amount: 900 },
      { "idempotency-key": transferId, ...DRY },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      dryRun: true,
      outcome: "would_pend_approval",
      transfer: { transferId, amount: 900 },
    });
    // Nothing proposed: no coordinator record, no hold.
    const status = await call(`/ledger/transfers/${transferId}`);
    expect(status.status).toBe(404);
    await status.body?.cancel();
    expect(await pendingHolds()).toBe(0);

    // A small one would commit; a poor one is refused as the write would be.
    const small = await as(
      agent.token,
      "POST",
      "/ledger/transfers",
      { fromAccount: from, toAccount: to, amount: 50 },
      { "idempotency-key": unique("dry-small"), ...DRY },
    );
    expect(await small.json()).toMatchObject({ outcome: "committed" });
    const poor = await as(
      agent.token,
      "POST",
      "/ledger/transfers",
      { fromAccount: from, toAccount: to, amount: 5_000 },
      { "idempotency-key": unique("dry-poor"), ...DRY },
    );
    expect(poor.status).toBe(422);
    await poor.body?.cancel();

    const who = await (
      await as(agent.token, "GET", "/whoami")
    ).json<{
      budget: { client: { transfer: { used: number } } };
    }>();
    expect(who.budget.client.transfer.used).toBe(0);
  });

  it("counts no dry-run write against the write budget", async () => {
    const agent = await createClient({ budget: { writesPerHour: 1 } });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const dry = await callAnonymous(`/kv/${unique("dry-write")}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${agent.token}`, ...DRY },
        body: "v",
      });
      expect(dry.status).toBe(200);
      await dry.body?.cancel();
    }
    const real = await callAnonymous(`/kv/${unique("real-write")}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${agent.token}` },
      body: "v",
    });
    expect(real.status).toBe(201);
    await real.body?.cancel();
  });

  it("refuses a dry run of minting or revoking a token", async () => {
    const parent = await createClient({ delegation: true });
    const mint = await as(parent.token, "POST", "/tokens", {}, DRY);
    expect(mint.status).toBe(400);
    await mint.body?.cancel();
    const revoke = await as(
      parent.token,
      "DELETE",
      "/tokens/0123456789abcdef",
      undefined,
      DRY,
    );
    expect(revoke.status).toBe(400);
    await revoke.body?.cancel();
    const listed = await (
      await as(parent.token, "GET", "/tokens")
    ).json<{
      tokens: unknown[];
    }>();
    expect(listed.tokens).toEqual([]);
  });

  it("counts lease and queue writes against the write budget, and not their reads", async () => {
    const agent = await createClient({ budget: { writesPerHour: 2 } });
    const lease = `{${unique("lease")}}`;
    const acquired = await as(
      agent.token,
      "POST",
      `/leases/${encodeURIComponent(lease)}/acquire`,
      { holder: "worker-1", ttlMs: 60_000 },
    );
    expect(acquired.status).toBe(200);
    await acquired.body?.cancel();
    const read = await as(
      agent.token,
      "GET",
      `/leases/${encodeURIComponent(lease)}`,
    );
    expect(read.status).toBe(200);
    await read.body?.cancel();
    const queue = unique("queue");
    const enqueued = await as(agent.token, "POST", `/queues/${queue}/items`, {
      value: { job: 1 },
    });
    expect(enqueued.ok).toBe(true);
    await enqueued.body?.cancel();
    const over = await as(agent.token, "POST", `/queues/${queue}/claim`, {});
    expect(over.status).toBe(429);
    expect((await over.json<ErrorBody>()).error).toBe("budget_exceeded");
  });
});
