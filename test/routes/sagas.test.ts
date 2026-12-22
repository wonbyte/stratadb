/**
 * Sagas through the Worker (src/routes/sagas.ts, the admin routes in
 * src/routes/admin.ts, the coordinator's side in src/coordinator/sagas.ts):
 * the steps run in order to completion, or the applied ones are undone
 * newest first; a dry run runs nothing; the token's scope, the review
 * prefixes and branches are checked at submission; a step waiting for
 * approval waits; a compensation that keeps failing leaves the saga stuck
 * for an operator, who retries or abandons it. specs/saga.spock models
 * the protocol; test/coordinator/sagas.test.ts the faults.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { coordinatorOfSaga } from "../../src/coordinator/coordinator";
import { clearConfigCache, DEFAULT_CONFIG } from "../../src/core/config";
import {
  MAX_SAGA_ATTEMPTS,
  MAX_SAGA_STEPS,
  type SagaView,
} from "../../src/coordinator/sagas";
import { clearClientCache } from "../../src/worker/clients";
import { clearSuspensionCache } from "../../src/worker/gate";
import {
  fetchThrough,
  losingFirstCoordinatorAnswer,
  newChaosStats,
} from "../support/chaos";
import {
  START_EARLY_TIMEOUT_MS,
  startEarlyInBudgetWindow,
} from "../support/clock";
import {
  call,
  callAnonymous,
  callJson,
  unique,
  uniqueOnShard,
  type ErrorBody,
} from "../support/helpers";

// Budgets count in fixed windows (an hour, a UTC day): a test that spends
// one starts far enough from the window's end not to cross it.
beforeEach(startEarlyInBudgetWindow, START_EARLY_TIMEOUT_MS);

afterEach(() => {
  clearClientCache();
  clearSuspensionCache();
});

interface Client {
  readonly name: string;
  readonly token: string;
}

type Saga = Omit<SagaView, "state"> & {
  status: SagaView["state"];
  cancelled?: boolean;
};

async function createClient(
  policy?: unknown,
  scope?: unknown,
): Promise<Client> {
  const name = unique("sg").toLowerCase().slice(0, 32);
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

function kvPath(key: string): string {
  return `/kv/${encodeURIComponent(key)}`;
}

async function put(key: string, value: string): Promise<number> {
  const response = await call(kvPath(key), { method: "PUT", body: value });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  return (await response.json<{ version: number }>()).version;
}

async function valueOf(key: string): Promise<string | null> {
  const response = await call(kvPath(key));
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  expect(response.status).toBe(200);
  return response.text();
}

function start(
  body: unknown,
  options: {
    token?: string;
    key?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  const headers = {
    "idempotency-key": options.key ?? unique("sk"),
    ...options.headers,
  };
  return options.token === undefined
    ? callJson("POST", "/sagas", body, headers)
    : as(options.token, "POST", "/sagas", body, headers);
}

async function started(
  body: unknown,
  options: { token?: string; key?: string } = {},
): Promise<Saga> {
  const response = await start(body, options);
  expect(response.status, await response.clone().text()).toBe(201);
  return response.json<Saga>();
}

async function refusal(response: Response): Promise<ErrorBody> {
  expect(response.status).toBeGreaterThanOrEqual(400);
  return response.json<ErrorBody>();
}

async function statusOf(id: string, token?: string): Promise<Saga> {
  const response =
    token === undefined
      ? await call(`/sagas/${id}`)
      : await as(token, "GET", `/sagas/${id}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json<Saga>();
}

/** Runs the saga's coordinator's alarm with the saga due now. */
async function recover(id: string): Promise<Saga> {
  const stub = coordinatorOfSaga(env, id);
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("UPDATE sagas SET due_at = 0 WHERE id = ?", id);
  });
  await runDurableObjectAlarm(stub);
  const view = await stub.sagaForReview(id);
  if (view === null) {
    throw new Error("the saga is gone");
  }
  const { state, ...rest } = view;
  return { ...rest, status: state };
}

async function account(
  prefix: string,
  shard: string,
  kind: "user" | "system" = "user",
): Promise<string> {
  const id = uniqueOnShard(prefix, shard);
  const response = await callJson("PUT", `/ledger/accounts/${id}`, { kind });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  await response.body?.cancel();
  return id;
}

async function balanceOf(id: string): Promise<number> {
  const response = await call(`/ledger/accounts/${id}`);
  expect(response.status).toBe(200);
  return (await response.json<{ balance: number }>()).balance;
}

/** A system account, and a user account funded from it. */
async function funded(
  amount: number,
  shards: readonly [string, string] = ["shard-0", "shard-1"],
): Promise<{ bank: string; user: string }> {
  const bank = await account("bank", shards[0], "system");
  const user = await account("user", shards[1]);
  const response = await callJson(
    "POST",
    "/ledger/transfers",
    { fromAccount: bank, toAccount: user, amount },
    { "idempotency-key": unique("fund") },
  );
  expect(response.status, await response.clone().text()).toBe(201);
  await response.body?.cancel();
  return { bank, user };
}

describe("a saga that completes", () => {
  it("runs every step in order, a step's condition naming an earlier one", async () => {
    const tag = unique("ok");
    const [a, b] = [`{${tag}}:a`, `{${tag}x}:b`];
    await put(a, "before");
    const saga = await started({
      steps: [
        { kv: { writes: [{ key: a, value: "one" }] } },
        {
          kv: {
            writes: [{ key: b, value: "two" }],
            reads: [{ key: a, version: { step: 0 } }],
          },
        },
      ],
    });
    expect(saga).toMatchObject({ status: "completed", position: 2 });
    expect(saga.id).toMatch(/^sg_\d+_[0-9a-f]{24}$/);
    expect(saga.steps.map((step) => step.state)).toEqual(["done", "done"]);
    expect(saga.steps[0]?.versions?.[a]).toEqual(expect.any(Number));
    expect(await valueOf(a)).toBe("one");
    expect(await valueOf(b)).toBe("two");
    // The answer names keys and versions, never values.
    expect(JSON.stringify(saga)).not.toContain("before");
    expect(JSON.stringify(saga)).not.toContain('"one"');
    expect(await statusOf(saga.id)).toMatchObject({ status: "completed" });
  });

  it("moves money and writes a key, and replays on the same idempotency key", async () => {
    const { bank, user } = await funded(500);
    const shop = await account("shop", "shard-2");
    const key = `{${unique("order")}}:paid`;
    const body = {
      steps: [
        {
          transfer: {
            transferId: unique("pay"),
            fromAccount: user,
            toAccount: shop,
            amount: 120,
          },
          compensation: { transfer: { transferId: unique("refund") } },
        },
        { kv: { writes: [{ key, value: "yes" }] } },
      ],
    };
    const idempotencyKey = unique("same");
    const first = await started(body, { key: idempotencyKey });
    expect(first.status).toBe("completed");
    expect(await balanceOf(user)).toBe(380);
    expect(await balanceOf(shop)).toBe(120);
    expect(await valueOf(key)).toBe("yes");

    const again = await start(body, { key: idempotencyKey });
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect((await again.json<Saga>()).id).toBe(first.id);
    expect(await balanceOf(user)).toBe(380);

    const changed = await start(
      { ...body, ttlSeconds: 120 },
      { key: idempotencyKey },
    );
    expect(changed.status).toBe(409);
    expect((await refusal(changed)).error).toBe("idempotency_conflict");
    expect(await balanceOf(bank)).toBe(-500);
  });
});

describe("the worked example of docs/agents.md", () => {
  /** The order saga of the guide, for a customer with `funds`. */
  async function order(funds: number): Promise<{ saga: Saga; key: string }> {
    const { user } = await funded(funds);
    const shop = await account("shop", "shard-2");
    const key = `{${unique("order")}}:state`;
    const saga = await started({
      steps: [
        {
          kv: {
            writes: [{ key, value: "reserved" }],
            reads: [{ key, version: null }],
          },
        },
        {
          transfer: {
            transferId: unique("pay"),
            fromAccount: user,
            toAccount: shop,
            amount: 1_250,
          },
          compensation: { transfer: { transferId: unique("refund") } },
        },
        {
          kv: {
            writes: [{ key, value: "paid" }],
            reads: [{ key, version: { step: 0 } }],
          },
          compensation: "none",
        },
      ],
    });
    return { saga, key };
  }

  it("completes when the customer can pay", async () => {
    const { saga, key } = await order(2_000);
    expect(saga.status).toBe("completed");
    expect(await valueOf(key)).toBe("paid");
  });

  it("restores the order when the customer cannot", async () => {
    const { saga, key } = await order(1_000);
    expect(saga).toMatchObject({
      status: "compensated",
      failure: { step: 1, code: "insufficient_funds" },
    });
    expect(await valueOf(key)).toBeNull();
  });
});

describe("a saga that fails", () => {
  it("fails a transfer step its one shard refuses, as two shards' coordinator would", async () => {
    // Review: both accounts on one shard, the shard's refusal was thrown
    // and counted as an unknown outcome: retried eight times, then stuck.
    const { user } = await funded(10, ["shard-0", "shard-1"]);
    const shop = await account("shop", "shard-1");
    const key = `{${unique("one")}}:k`;
    const saga = await started({
      steps: [
        { kv: { writes: [{ key, value: "reserved" }] } },
        {
          transfer: {
            transferId: unique("pay"),
            fromAccount: user,
            toAccount: shop,
            amount: 60,
          },
          compensation: "none",
        },
      ],
    });
    expect(saga).toMatchObject({
      status: "compensated",
      failure: { step: 1, code: "insufficient_funds" },
    });
    expect(await valueOf(key)).toBeNull();
    expect(await balanceOf(user)).toBe(10);
  });

  it("undoes the applied steps newest first when a step is refused for good", async () => {
    const { user } = await funded(100);
    const shop = await account("shop", "shard-2");
    const tag = unique("comp");
    const [created, updated] = [`{${tag}}:new`, `{${tag}}:old`];
    await put(updated, "original");
    const saga = await started({
      steps: [
        {
          kv: {
            writes: [
              { key: created, value: "x" },
              { key: updated, value: "y" },
            ],
          },
        },
        {
          transfer: {
            transferId: unique("pay"),
            fromAccount: user,
            toAccount: shop,
            amount: 60,
          },
          compensation: { transfer: { transferId: unique("refund") } },
        },
        {
          // More than is left: insufficient funds, for good.
          transfer: {
            transferId: unique("over"),
            fromAccount: user,
            toAccount: shop,
            amount: 60,
          },
          compensation: "none",
        },
      ],
    });
    expect(saga.status, JSON.stringify(saga)).toBe("compensated");
    expect(saga.failure).toMatchObject({ step: 2, code: "insufficient_funds" });
    expect(saga.steps.map((step) => step.state)).toEqual([
      "compensated",
      "compensated",
      "failed",
    ]);
    expect(await valueOf(created)).toBeNull();
    expect(await valueOf(updated)).toBe("original");
    expect(await balanceOf(user)).toBe(100);
    expect(await balanceOf(shop)).toBe(0);
  });

  it("does not put back a key it deleted that someone wrote and deleted again", async () => {
    const policy = { approval: { transferOverMinor: 100 } };
    const agent = await createClient(policy);
    const { user } = await funded(1_000);
    const shop = await account("shop", "shard-2");
    const tag = unique("aba");
    const [touched, quiet] = [`{${tag}}:touched`, `{${tag}}:quiet`];
    await put(touched, "original");
    await put(quiet, "original");
    const transferId = unique("big");
    const saga = await started(
      {
        steps: [
          { kv: { writes: [{ key: quiet, delete: true }] } },
          { kv: { writes: [{ key: touched, delete: true }] } },
          {
            transfer: {
              transferId,
              fromAccount: user,
              toAccount: shop,
              amount: 500,
            },
            compensation: { transfer: { transferId: unique("refund") } },
          },
        ],
      },
      { token: agent.token },
    );
    expect(saga).toMatchObject({ status: "running", waiting: "approval" });
    expect(await valueOf(touched)).toBeNull();

    // Someone else's write, and their delete of it: the key is absent
    // again, as the saga left it, but it is not the saga's to restore.
    await put(touched, "theirs");
    const deleted = await call(kvPath(touched), { method: "DELETE" });
    expect(deleted.status).toBeLessThan(300);
    await deleted.body?.cancel();

    const transfer = await (
      await call(`/ledger/transfers/${transferId}`)
    ).json<{ approvalId: string }>();
    const rejected = await call(
      `/admin/approvals/${transfer.approvalId}/reject`,
      { method: "POST" },
    );
    expect(rejected.status).toBe(200);
    await rejected.body?.cancel();
    let after = await recover(saga.id);
    for (
      let tries = 0;
      after.status === "compensating" && tries < 12;
      tries++
    ) {
      after = await recover(saga.id);
    }
    // Stuck on the key written since, for an operator; not undone.
    expect(after.status).toBe("stuck");
    expect(await valueOf(touched)).toBeNull();
    expect(after.steps[1]?.state).toBe("compensating");
  });

  it("refuses a step whose overwritten values are too large to keep", async () => {
    const agent = await createClient({});
    const tag = unique("large");
    const keys = Array.from({ length: 12 }, (_, index) => `{${tag}}:${index}`);
    for (const key of keys) {
      await put(key, "x".repeat(60_000));
    }
    const saga = await started(
      {
        steps: [{ kv: { writes: keys.map((key) => ({ key, value: "new" })) } }],
      },
      { token: agent.token },
    );
    expect(saga.status).toBe("compensated");
    expect(saga.failure).toMatchObject({ step: 0, code: "payload_too_large" });
    expect(await valueOf(keys[0] as string)).toHaveLength(60_000);
  });

  it("puts back a key it deleted when no one wrote it since", async () => {
    const agent = await createClient({});
    const tag = unique("restore");
    const key = `{${tag}}:k`;
    await put(key, "original");
    const saga = await started(
      {
        steps: [
          { kv: { writes: [{ key, delete: true }] } },
          {
            kv: {
              reads: [{ key: `{${tag}}:none`, version: 7 }],
              writes: [{ key: `{${tag}}:none`, value: "x" }],
            },
          },
        ],
      },
      { token: agent.token },
    );
    expect(saga.status).toBe("compensated");
    expect(await valueOf(key)).toBe("original");
  });

  it("stops on a cancel, and compensates what it applied", async () => {
    const policy = { approval: { transferOverMinor: 100 } };
    const agent = await createClient(policy);
    const { user } = await funded(1_000);
    const shop = await account("shop", "shard-2");
    const key = `{${unique("cancel")}}:k`;
    const transferId = unique("big");
    const saga = await started(
      {
        steps: [
          { kv: { writes: [{ key, value: "reserved" }] } },
          {
            transfer: {
              transferId,
              fromAccount: user,
              toAccount: shop,
              amount: 500,
            },
            compensation: { transfer: { transferId: unique("refund") } },
          },
        ],
      },
      { token: agent.token },
    );
    // The large transfer waits for an operator: so does the saga.
    expect(saga).toMatchObject({ status: "running", waiting: "approval" });
    expect(await valueOf(key)).toBe("reserved");

    const cancelled = await as(agent.token, "POST", `/sagas/${saga.id}/cancel`);
    expect(cancelled.status).toBe(200);
    const answer = await cancelled.json<Saga>();
    expect(answer).toMatchObject({ cancelled: true, cancel: "agent" });
    // It waits for the transfer's outcome before it undoes anything.
    expect(answer.status).toBe("running");
    expect(await valueOf(key)).toBe("reserved");

    const transfer = await (
      await call(`/ledger/transfers/${transferId}`)
    ).json<{ approvalId: string }>();
    const rejected = await call(
      `/admin/approvals/${transfer.approvalId}/reject`,
      { method: "POST" },
    );
    expect(rejected.status).toBe(200);
    await rejected.body?.cancel();
    const after = await recover(saga.id);
    expect(after.status).toBe("compensated");
    expect(after.steps.map((step) => step.state)).toEqual([
      "compensated",
      "failed",
    ]);
    expect(await valueOf(key)).toBeNull();
    expect(await balanceOf(user)).toBe(1_000);

    const again = await as(agent.token, "POST", `/sagas/${saga.id}/cancel`);
    expect((await again.json<Saga>()).cancelled).toBe(false);
  });

  it("is stuck when a compensation keeps failing, and an operator abandons it", async () => {
    const policy = { approval: { transferOverMinor: 100 } };
    const agent = await createClient(policy);
    const { user } = await funded(1_000);
    const shop = await account("shop", "shard-2");
    const key = `{${unique("stuck")}}:k`;
    const transferId = unique("big");
    const saga = await started(
      {
        steps: [
          { kv: { writes: [{ key, value: "mine" }] } },
          {
            transfer: {
              transferId,
              fromAccount: user,
              toAccount: shop,
              amount: 500,
            },
            compensation: { transfer: { transferId: unique("refund") } },
          },
        ],
      },
      { token: agent.token },
    );
    expect(saga.waiting).toBe("approval");
    // Someone else writes the key after the step: restoring it would undo
    // their write, so the compensation is refused.
    await put(key, "theirs");
    const transfer = await (
      await call(`/ledger/transfers/${transferId}`)
    ).json<{ approvalId: string }>();
    await (
      await call(`/admin/approvals/${transfer.approvalId}/reject`, {
        method: "POST",
      })
    ).body?.cancel();

    let view = await recover(saga.id);
    for (let tries = 0; view.status === "compensating"; tries += 1) {
      expect(tries).toBeLessThan(MAX_SAGA_ATTEMPTS + 2);
      // semguard: -typescript/no-await-in-loop -- one retry after another
      view = await recover(saga.id);
    }
    expect(view.status).toBe("stuck");
    // Refused each time, nothing in doubt: stuck for failing, not in doubt.
    expect(view.stuckReason).toBe("failing");
    expect(view.steps[0]).toMatchObject({
      state: "compensating",
      compensationError: { code: "transaction_conflict" },
    });
    expect(await valueOf(key)).toBe("theirs");

    const listed = await call("/admin/sagas?status=stuck");
    expect(listed.status).toBe(200);
    const { sagas } = await listed.json<{ sagas: { id: string }[] }>();
    expect(sagas.map((one) => one.id)).toContain(saga.id);

    const retried = await callJson("POST", `/admin/sagas/${saga.id}/retry`, {
      note: "tried again",
    });
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({
      changed: true,
      // Back to compensating, its count reset: tried again at once, and
      // refused again.
      saga: { status: "compensating", attempts: 1 },
    });

    // Only a stuck saga is abandoned: this one is compensating again.
    const early = await callJson("POST", `/admin/sagas/${saga.id}/abandon`, {});
    expect(await early.json()).toMatchObject({ changed: false });
    view = await recover(saga.id);
    for (let tries = 0; view.status === "compensating"; tries += 1) {
      expect(tries).toBeLessThan(MAX_SAGA_ATTEMPTS + 2);
      // semguard: -typescript/no-await-in-loop -- one retry after another
      view = await recover(saga.id);
    }
    expect(view.status).toBe("stuck");

    const abandoned = await callJson(
      "POST",
      `/admin/sagas/${saga.id}/abandon`,
      { note: "their write stays; refunded by hand" },
    );
    expect(abandoned.status).toBe(200);
    expect(await abandoned.json()).toMatchObject({
      changed: true,
      saga: {
        status: "abandoned",
        note: "their write stays; refunded by hand",
      },
    });
    expect(await statusOf(saga.id, agent.token)).toMatchObject({
      status: "abandoned",
    });
  });
});

describe("a saga's budget", () => {
  it("stays counted when its own first start committed and lost its answer", async () => {
    const agent = await createClient({
      budget: { transferMinorPerDay: 300 },
    });
    const { user } = await funded(1_000);
    const shop = await account("shop", "shard-2");
    const stats = newChaosStats();
    const response = await fetchThrough(
      losingFirstCoordinatorAnswer(stats),
      agent.token,
      "/sagas",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": unique("lost"),
        },
        body: JSON.stringify({
          steps: [
            {
              transfer: {
                transferId: unique("pay"),
                fromAccount: user,
                toAccount: shop,
                amount: 200,
              },
              compensation: "none",
            },
          ],
        }),
      },
    );
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    await response.body?.cancel();
    expect([stats.calls, stats.droppedResponses]).toEqual([2, 1]);
    const who = await (
      await as(agent.token, "GET", "/whoami")
    ).json<{
      budget: { client: { transfer: { used: number } } };
    }>();
    expect(who.budget.client.transfer.used).toBe(200);
  });
});

describe("an abandoned saga's budget", () => {
  it("keeps counted a compensation that was sent (review: it was given back)", async () => {
    const agent = await createClient({
      approval: { transferOverMinor: 100 },
      budget: { transferMinorPerDay: 10_000 },
    });
    const { bank, user } = await funded(1_000);
    const shop = await account("shop", "shard-2");
    const big = unique("big");
    const saga = await started(
      {
        steps: [
          {
            transfer: {
              transferId: unique("pay"),
              fromAccount: user,
              toAccount: shop,
              amount: 50,
            },
            compensation: { transfer: { transferId: unique("refund") } },
          },
          {
            transfer: {
              transferId: big,
              fromAccount: user,
              toAccount: shop,
              amount: 200,
            },
            compensation: "none",
          },
        ],
      },
      { token: agent.token },
    );
    expect(saga.waiting).toBe("approval");
    // The shop spends what it was paid: the refund is refused each time.
    const spent = await callJson(
      "POST",
      "/ledger/transfers",
      { fromAccount: shop, toAccount: bank, amount: 50 },
      { "idempotency-key": unique("spend") },
    );
    expect(spent.status, await spent.clone().text()).toBe(201);
    await spent.body?.cancel();
    const held = await (
      await call(`/ledger/transfers/${big}`)
    ).json<{ approvalId: string }>();
    await (
      await call(`/admin/approvals/${held.approvalId}/reject`, {
        method: "POST",
      })
    ).body?.cancel();
    let view = await recover(saga.id);
    for (let tries = 0; view.status === "compensating"; tries += 1) {
      expect(tries).toBeLessThan(MAX_SAGA_ATTEMPTS + 2);
      // semguard: -typescript/no-await-in-loop -- one retry after another
      view = await recover(saga.id);
    }
    expect(view.status).toBe("stuck");
    expect(view.steps[0]).toMatchObject({ state: "compensating" });
    const abandoned = await callJson(
      "POST",
      `/admin/sagas/${saga.id}/abandon`,
      {},
    );
    expect(abandoned.status).toBe(200);
    await abandoned.body?.cancel();
    // The recovery alarm gives back what an ended saga did not use. Kept:
    // the payment (applied) and its refund (sent, its outcome not known
    // to be nothing). Given back: the big transfer, never applied. At the
    // alarm as abandoning armed it, its due time not forced (review: it
    // was due a day later, and the budget stayed counted until then).
    expect(await runDurableObjectAlarm(coordinatorOfSaga(env, saga.id))).toBe(
      true,
    );
    const whoami = await (
      await as(agent.token, "GET", "/whoami")
    ).json<{ budget: { client: { transfer: { used: number } } } }>();
    expect(whoami.budget.client.transfer.used).toBe(100);
  });
});

describe("guard rails mid-saga", () => {
  const POLICY = { approval: { transferOverMinor: 100 }, delegation: true };

  /** A saga of a write, a transfer held for approval, and a write. */
  async function heldSaga(token: string): Promise<{
    saga: Saga;
    keys: [string, string];
    user: string;
    transferId: string;
  }> {
    const { user } = await funded(1_000);
    const shop = await account("shop", "shard-2");
    const tag = unique("mid");
    const keys: [string, string] = [`{${tag}}:a`, `{${tag}}x:c`];
    const transferId = unique("big");
    const saga = await started(
      {
        steps: [
          { kv: { writes: [{ key: keys[0], value: "first" }] } },
          {
            transfer: {
              transferId,
              fromAccount: user,
              toAccount: shop,
              amount: 500,
            },
            compensation: { transfer: { transferId: unique("refund") } },
          },
          { kv: { writes: [{ key: keys[1], value: "last" }] } },
        ],
      },
      { token },
    );
    expect(saga.waiting).toBe("approval");
    return { saga, keys, user, transferId };
  }

  async function approve(transferId: string): Promise<void> {
    const transfer = await (
      await call(`/ledger/transfers/${transferId}`)
    ).json<{ approvalId: string }>();
    const approved = await call(
      `/admin/approvals/${transfer.approvalId}/approve`,
      { method: "POST" },
    );
    expect(approved.status, await approved.clone().text()).toBe(200);
    await approved.body?.cancel();
  }

  it("pauses while the client is suspended, and goes on once resumed", async () => {
    const agent = await createClient(POLICY);
    const { saga, keys, user, transferId } = await heldSaga(agent.token);
    await approve(transferId);
    const suspended = await callJson(
      "POST",
      `/admin/clients/${agent.name}/suspend`,
      {},
    );
    expect(suspended.status).toBe(200);
    await suspended.body?.cancel();
    clearSuspensionCache();

    const paused = await recover(saga.id);
    expect(paused).toMatchObject({
      status: "running",
      waiting: "client_suspended",
    });
    // Not even the approved transfer's answer is taken (that goes through
    // the gate too): nothing moves until the client is resumed.
    expect(paused.steps.map((step) => step.state)).toEqual([
      "done",
      "running",
      "pending",
    ]);
    expect(await valueOf(keys[1])).toBeNull();
    expect(await balanceOf(user)).toBe(500);

    const resumed = await call(`/admin/clients/${agent.name}/resume`, {
      method: "POST",
    });
    expect(resumed.status).toBe(200);
    await resumed.body?.cancel();
    clearSuspensionCache();
    const after = await recover(saga.id);
    expect(after.status).toBe("completed");
    expect(await valueOf(keys[1])).toBe("last");
  });

  it("waits out maintenance mode, writing nothing meanwhile", async () => {
    const agent = await createClient(POLICY);
    const { saga, keys, transferId } = await heldSaga(agent.token);
    await approve(transferId);
    const set = await callJson("PUT", "/admin/config", {
      ...DEFAULT_CONFIG,
      readOnly: true,
    });
    expect(set.status).toBe(200);
    await set.body?.cancel();
    try {
      clearConfigCache();
      const paused = await recover(saga.id);
      expect(paused).toMatchObject({ status: "running", waiting: "read_only" });
      expect(await valueOf(keys[1])).toBeNull();
    } finally {
      const back = await callJson("PUT", "/admin/config", DEFAULT_CONFIG);
      await back.body?.cancel();
      clearConfigCache();
    }
    const after = await recover(saga.id);
    expect(after).toMatchObject({ status: "completed", attempts: 0 });
    expect(await valueOf(keys[1])).toBe("last");
  });

  it("compensates once the minted token that started it is revoked", async () => {
    const agent = await createClient(POLICY);
    // It outlives the saga (an hour): one that would not is refused.
    const mint = await as(agent.token, "POST", "/tokens", {
      label: "sub-agent",
      ttlSeconds: 7_200,
    });
    expect(mint.status, await mint.clone().text()).toBe(201);
    const child = await mint.json<{ id: string; token: string }>();
    const { saga, keys, user, transferId } = await heldSaga(child.token);
    const revoked = await as(agent.token, "DELETE", `/tokens/${child.id}`);
    expect(revoked.status).toBe(204);
    await approve(transferId);
    clearClientCache();

    // The refund is a transfer as large: it waits for approval too.
    const refunding = await recover(saga.id);
    expect(refunding).toMatchObject({
      status: "compensating",
      cancel: "credential",
      waiting: "approval",
    });
    const refund = refunding.steps[1]?.compensationTransferId;
    expect(refund).toEqual(expect.any(String));
    await approve(refund ?? "");
    const after = await recover(saga.id);
    // The step in flight is resolved; the next one never starts, and the
    // applied ones are undone with the client's standing.
    expect(after).toMatchObject({
      status: "compensated",
      cancel: "credential",
    });
    expect(after.steps.map((step) => step.state)).toEqual([
      "compensated",
      "compensated",
      "skipped",
    ]);
    expect(await valueOf(keys[0])).toBeNull();
    expect(await valueOf(keys[1])).toBeNull();
    expect(await balanceOf(user)).toBe(1_000);
  });
});

describe("submission", () => {
  it("checks a dry run's plan and scope and runs nothing", async () => {
    const key = `{${unique("dry")}}:k`;
    const response = await start(
      { steps: [{ kv: { writes: [{ key, value: "v" }] } }] },
      { headers: { "x-stratadb-dry-run": "true" } },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      dryRun: true,
      outcome: "would_run",
      steps: [{ index: 0, kind: "kv", compensation: "restore" }],
    });
    expect(await valueOf(key)).toBeNull();
    const listed = await (await call("/sagas")).json<{ sagas: Saga[] }>();
    expect(
      listed.sagas.some((saga) => saga.steps[0]?.keys?.includes(key)),
    ).toBe(false);
  });

  it("refuses keys and accounts outside the token's scope", async () => {
    const prefix = `{${unique("mine")}}:`;
    const agent = await createClient(undefined, {
      keys: [prefix],
      ledger: "read",
    });
    const outside = await start(
      {
        steps: [
          { kv: { writes: [{ key: `{${unique("x")}}:k`, value: "v" }] } },
        ],
      },
      { token: agent.token },
    );
    expect(outside.status).toBe(403);
    expect((await refusal(outside)).error).toBe("forbidden");
    const { user } = await funded(10);
    const money = await start(
      {
        steps: [
          {
            transfer: {
              transferId: unique("t"),
              fromAccount: user,
              toAccount: user,
              amount: 1,
            },
            compensation: "none",
          },
        ],
      },
      { token: agent.token },
    );
    expect(money.status).toBe(403);
    await money.body?.cancel();
    const inside = await started(
      { steps: [{ kv: { writes: [{ key: `${prefix}k`, value: "v" }] } }] },
      { token: agent.token },
    );
    expect(inside.status).toBe("completed");
  });

  it("refuses review prefixes, branches and malformed plans", async () => {
    const reviewed = `{${unique("rev")}}:`;
    const agent = await createClient({
      requireChangesets: { prefixes: [reviewed] },
    });
    const review = await start(
      { steps: [{ kv: { writes: [{ key: `${reviewed}k`, value: "v" }] } }] },
      { token: agent.token },
    );
    expect(review.status).toBe(403);
    expect((await refusal(review)).error).toBe("changeset_required");

    const branch = await start({
      steps: [{ kv: { writes: [{ key: "{b}:k", value: "v" }] } }],
      branch: "br_0_000000000000000000000000",
    });
    expect(branch.status).toBe(400);
    expect((await refusal(branch)).reason).toMatch(/branch/);

    const tooMany = await start({
      steps: Array.from({ length: MAX_SAGA_STEPS + 1 }, (_, index) => ({
        kv: { writes: [{ key: `{many}:${index}`, value: "v" }] },
      })),
    });
    expect(tooMany.status).toBe(400);
    await tooMany.body?.cancel();

    const noCompensation = await start({
      steps: [
        {
          transfer: {
            transferId: unique("t"),
            fromAccount: "a",
            toAccount: "b",
            amount: 1,
          },
        },
      ],
    });
    expect(noCompensation.status).toBe(400);
    await noCompensation.body?.cancel();

    const noneNotLast = await start({
      steps: [
        {
          kv: { writes: [{ key: "{n}:a", value: "v" }] },
          compensation: "none",
        },
        { kv: { writes: [{ key: "{n}:b", value: "v" }] } },
      ],
    });
    expect(noneNotLast.status).toBe(400);
    await noneNotLast.body?.cancel();

    const laterStep = await start({
      steps: [
        {
          kv: {
            writes: [{ key: "{l}:a", value: "v" }],
            reads: [{ key: "{l}:b", version: { step: 1 } }],
          },
        },
        { kv: { writes: [{ key: "{l}:b", value: "v" }] } },
      ],
    });
    expect(laterStep.status).toBe(400);
    await laterStep.body?.cancel();

    const noKey = await callJson("POST", "/sagas", {
      steps: [{ kv: { writes: [{ key: "{k}:a", value: "v" }] } }],
    });
    expect(noKey.status).toBe(400);
    await noKey.body?.cancel();
  });

  it("shows a client only its own sagas", async () => {
    const [one, other] = [await createClient(), await createClient()];
    const saga = await started(
      {
        steps: [
          { kv: { writes: [{ key: `{${unique("own")}}:k`, value: "v" }] } },
        ],
      },
      { token: one.token },
    );
    const hidden = await as(other.token, "GET", `/sagas/${saga.id}`);
    expect(hidden.status).toBe(404);
    await hidden.body?.cancel();
    const cancel = await as(other.token, "POST", `/sagas/${saga.id}/cancel`);
    expect(cancel.status).toBe(404);
    await cancel.body?.cancel();
    const mine = await (
      await as(one.token, "GET", "/sagas?status=completed")
    ).json<{ sagas: Saga[] }>();
    expect(mine.sagas.map((each) => each.id)).toEqual([saga.id]);
    const theirs = await (
      await as(other.token, "GET", "/sagas")
    ).json<{
      sagas: Saga[];
    }>();
    expect(theirs.sagas).toEqual([]);
    const bad = await as(one.token, "GET", "/sagas?status=done");
    expect(bad.status).toBe(400);
    await bad.body?.cancel();
  });

  it("counts a write per key-value step against the budget, and refuses a saga past it", async () => {
    const agent = await createClient({ budget: { writesPerHour: 4 } });
    const tag = unique("budget");
    const plan = (n: number) => ({
      steps: Array.from({ length: n }, (_, index) => ({
        kv: { writes: [{ key: `{${tag}}:${n}-${index}`, value: "v" }] },
      })),
    });
    const three = await started(plan(3), { token: agent.token });
    expect(three.status).toBe("completed");
    const whoami = await (
      await as(agent.token, "GET", "/whoami")
    ).json<{
      budget: { client: { write: { used: number } } };
    }>();
    expect(whoami.budget.client.write.used).toBe(3);
    const over = await start(plan(2), { token: agent.token });
    expect((await refusal(over)).error).toBe("budget_exceeded");
    expect(await valueOf(`{${tag}}:2-0`)).toBeNull();
  });

  it("refuses a read at version 0 when the plan is checked", async () => {
    // Review: the plan took it, and the step then failed at its commit.
    const key = `{${unique("v0")}}:k`;
    const refused = await refusal(
      await start({
        steps: [
          {
            kv: {
              reads: [{ key, version: 0 }],
              writes: [{ key, value: "v" }],
            },
          },
        ],
      }),
    );
    expect(refused.error).toBe("invalid_request");
    expect(refused.reason).toContain("positive integer");
  });

  it("refuses a saga that would outlive the minted token starting it", async () => {
    const agent = await createClient({ delegation: true });
    const mint = await as(agent.token, "POST", "/tokens", {
      label: "short",
      ttlSeconds: 600,
    });
    expect(mint.status, await mint.clone().text()).toBe(201);
    const child = (await mint.json<{ token: string }>()).token;
    const plan = (ttlSeconds?: number) => ({
      steps: [
        { kv: { writes: [{ key: `{${unique("ttl")}}:k`, value: "v" }] } },
      ],
      ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
    });
    // The default hour runs past the token's ten minutes.
    const refused = await refusal(await start(plan(), { token: child }));
    expect(refused.error).toBe("invalid_request");
    expect(refused.reason).toMatch(/minted token's expiry/);
    const dry = await start(plan(3_600), {
      token: child,
      headers: { "x-stratadb-dry-run": "true" },
    });
    expect(dry.status).toBe(400);
    await dry.body?.cancel();
    const fits = await started(plan(300), { token: child });
    expect(fits.status).toBe("completed");
  });

  it("shows a saga only to a token whose scope covers its steps and compensations, and answers 404 otherwise", async () => {
    const prefix = `{${unique("comp")}}:`;
    const agent = await createClient({ delegation: true });
    const { user } = await funded(100);
    const shop = await account("shop", "shard-2");
    const paid = await started(
      {
        steps: [
          {
            transfer: {
              transferId: unique("pay"),
              fromAccount: user,
              toAccount: shop,
              amount: 10,
            },
            compensation: { transfer: { transferId: unique("back") } },
          },
        ],
      },
      { token: agent.token },
    );
    const written = await started(
      {
        steps: [
          {
            kv: { writes: [{ key: `${prefix}a`, value: "v" }] },
            // Its compensation writes a key outside the prefix.
            compensation: {
              kv: {
                writes: [{ key: `{${unique("elsewhere")}}:b`, value: "x" }],
              },
            },
          },
        ],
      },
      { token: agent.token },
    );
    const mint = await as(agent.token, "POST", "/tokens", {
      label: "narrow",
      ttlSeconds: 600,
      scope: { keys: [prefix], ledger: "none" },
    });
    expect(mint.status, await mint.clone().text()).toBe(201);
    const child = (await mint.json<{ token: string }>()).token;

    // A saga whose step and compensation are both within the prefix.
    const inside = await started(
      {
        steps: [
          {
            kv: { writes: [{ key: `${prefix}c`, value: "v" }] },
            compensation: {
              kv: { writes: [{ key: `${prefix}d`, value: "x" }] },
            },
          },
        ],
      },
      { token: agent.token },
    );

    // No ledger read: the transfer's saga is as one that does not exist,
    // and is not listed.
    const hidden = await as(child, "GET", `/sagas/${paid.id}`);
    expect(hidden.status).toBe(404);
    expect((await refusal(hidden)).error).toBe("not_found");
    // The step's key is the token's, its compensation's is not: the view
    // would name the other key, so the saga is not shown either.
    const outside = await as(child, "GET", `/sagas/${written.id}`);
    expect(outside.status).toBe(404);
    expect((await refusal(outside)).error).toBe("not_found");
    const cancel = await as(child, "POST", `/sagas/${written.id}/cancel`);
    expect(cancel.status).toBe(404);
    await cancel.body?.cancel();
    const listed = (
      await (await as(child, "GET", "/sagas")).json<{ sagas: Saga[] }>()
    ).sagas.map((each) => each.id);
    expect(listed).toContain(inside.id);
    expect(listed).not.toContain(written.id);
    expect(listed).not.toContain(paid.id);

    // Within the token's scope: shown, and cancelled.
    const shown = await as(child, "GET", `/sagas/${inside.id}`);
    expect(shown.status).toBe(200);
    await shown.body?.cancel();
    const cancelled = await as(child, "POST", `/sagas/${inside.id}/cancel`);
    expect(cancelled.status).toBe(200);
    await cancelled.body?.cancel();

    // The parent token sees and lists all three.
    for (const saga of [paid, written, inside]) {
      const own = await as(agent.token, "GET", `/sagas/${saga.id}`);
      expect(own.status).toBe(200);
      await own.body?.cancel();
    }
  });

  it("does not show a transfer back from an account outside the token's accounts", async () => {
    const agent = await createClient({ delegation: true });
    const { user } = await funded(100);
    const shop = await account("shop", "shard-2");
    const paid = await started(
      {
        steps: [
          {
            transfer: {
              transferId: unique("pay"),
              fromAccount: user,
              toAccount: shop,
              amount: 10,
            },
            compensation: { transfer: { transferId: unique("back") } },
          },
        ],
      },
      { token: agent.token },
    );
    // May debit the user's account ("user-..."), not the shop's the
    // compensation debits.
    const mint = await as(agent.token, "POST", "/tokens", {
      label: "user-only",
      ttlSeconds: 600,
      scope: { ledger: "write", accounts: ["user-"] },
    });
    expect(mint.status, await mint.clone().text()).toBe(201);
    const child = (await mint.json<{ token: string }>()).token;
    const hidden = await as(child, "GET", `/sagas/${paid.id}`);
    expect(hidden.status).toBe(404);
    await hidden.body?.cancel();
    const listed = await (
      await as(child, "GET", "/sagas")
    ).json<{ sagas: Saga[] }>();
    expect(listed.sagas.map((each) => each.id)).not.toContain(paid.id);
  });

  it("lists the newest first, and an operator the stuck ones above all", async () => {
    const agent = await createClient();
    const plan = () => ({
      steps: [
        { kv: { writes: [{ key: `{${unique("order")}}:k`, value: "v" }] } },
      ],
    });
    const first = await started(plan(), { token: agent.token });
    const second = await started(plan(), { token: agent.token });
    const mine = await (
      await as(agent.token, "GET", "/sagas")
    ).json<{ sagas: Saga[] }>();
    expect(mine.sagas.map((each) => each.id)).toEqual([second.id, first.id]);

    // The older one stuck: an operator's list puts it above the newer.
    await runInDurableObject(coordinatorOfSaga(env, first.id), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE sagas SET state = 'stuck', stuck_reason = 'failing' WHERE id = ?",
        first.id,
      );
    });
    const all = await (await call("/admin/sagas")).json<{ sagas: Saga[] }>();
    const states = all.sagas.map((each) => each.status);
    const lastStuck = states.lastIndexOf("stuck");
    expect(states.slice(0, lastStuck + 1).every((one) => one === "stuck")).toBe(
      true,
    );
    expect(all.sagas.slice(0, lastStuck + 1).map((each) => each.id)).toContain(
      first.id,
    );
    expect(all.sagas.length).toBeLessThanOrEqual(100);
    await runInDurableObject(coordinatorOfSaga(env, first.id), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE sagas SET state = 'completed', stuck_reason = NULL WHERE id = ?",
        first.id,
      );
    });
  });

  it("is in whoami's features", async () => {
    const response = await call("/whoami");
    expect((await response.json<{ features: string[] }>()).features).toContain(
      "sagas",
    );
  });
});
