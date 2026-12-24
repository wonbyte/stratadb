/**
 * The kill switch and the activity log through the Worker
 * (src/worker/gate.ts, src/routes/data.ts `handleData`, /admin/clients/
 * <name>/suspend|resume|activity, GET /me/activity): a suspension refuses
 * the next write wherever it comes from (a client token, a minted token,
 * an MCP tool call), no write lands after `suspend` answers, reads stop
 * within the isolate's short cache, `/whoami` tells the agent, and every
 * write of a named client leaves one entry with no key or path in it.
 * The object's side is in test/budget/gate.test.ts.
 */
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { budgetFor, budgetName } from "../../src/budget/budget";
import {
  LONGEST_WRITE_MS,
  SUSPENSION_CACHE_MS,
  clearSuspensionCache,
} from "../../src/worker/gate";
import { clearChildCache } from "../../src/worker/delegation";
import { clearClientCache } from "../../src/worker/clients";
import { routeNameOf } from "../../src/core/observability";
import {
  call,
  callAnonymous,
  callJson,
  envWith,
  unique,
  type ErrorBody,
} from "../support/helpers";
import { runtimeNow, clockPast } from "../support/clock";

type WorkerRequest = Parameters<typeof worker.fetch>[0];

afterEach(() => {
  vi.restoreAllMocks();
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
  const name = unique("kill").toLowerCase().slice(0, 32);
  const response = await callJson("POST", "/admin/clients", {
    name,
    policy,
    scope,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return { name, token: (await response.json<{ token: string }>()).token };
}

function as(
  token: string,
  method: string,
  path: string,
  body?: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return callAnonymous(path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...headers },
    ...(body === undefined ? {} : { body }),
  });
}

async function suspend(
  name: string,
  reason?: string,
): Promise<{
  since: number;
  drained: boolean;
  inFlight: number;
  exact: boolean;
  effectiveBy: number | null;
  shards: {
    shards: number;
    reached: number;
    pending: number;
    inDoubt: number;
  } | null;
}> {
  const response = await callJson(
    "POST",
    `/admin/clients/${name}/suspend`,
    reason === undefined ? {} : { reason },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json();
}

async function resume(name: string): Promise<void> {
  const response = await call(`/admin/clients/${name}/resume`, {
    method: "POST",
  });
  expect(response.status).toBe(200);
  await response.body?.cancel();
}

async function errorOf(response: Response): Promise<ErrorBody> {
  return response.json<ErrorBody>();
}

interface Entry {
  seq: number;
  route: string;
  method: string;
  status: number | null;
  error: string | null;
  outcome: string;
  tokenId: string | null;
  grantId: string | null;
  clientRequestId: string | null;
  idempotencyKeyRef: string | null;
  keys: number | null;
  count: number;
  lastAt: number;
}

async function myActivity(
  token: string,
  query = "",
): Promise<{ entries: Entry[]; cursor: string | null; recorded: boolean }> {
  const response = await as(token, "GET", `/me/activity${query}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json();
}

describe("suspending a client", () => {
  it("refuses its next write and read at once, tells it on /whoami, and resumes", async () => {
    const agent = await createClient();
    const key = unique("ks/a");
    const before = await as(agent.token, "PUT", `/kv/${key}`, "v1");
    expect(before.status).toBe(201);
    await before.body?.cancel();

    const askedAt = runtimeNow();
    const suspended = await suspend(
      agent.name,
      "loops on refunds; token may be leaked",
    );
    // A client without a budget is on the cached path, but the
    // suspension reached every shard before the answer (I63): no write of
    // it lands from now on, so it is drained, effective now.
    expect(suspended).toMatchObject({
      exact: false,
      drained: true,
      shards: { pending: 0, inDoubt: 0 },
    });
    expect(suspended.shards?.reached).toBe(suspended.shards?.shards);
    expect(suspended.effectiveBy).toBeGreaterThanOrEqual(askedAt);
    expect(suspended.effectiveBy).toBeLessThan(
      askedAt + SUSPENSION_CACHE_MS + LONGEST_WRITE_MS,
    );

    const write = await as(agent.token, "PUT", `/kv/${key}`, "v2");
    expect(write.status).toBe(403);
    const body = await errorOf(write);
    expect(body).toMatchObject({ error: "client_suspended", retryable: false });
    // The operator's reason is never shown to the client.
    expect(JSON.stringify(body)).not.toContain("refunds");
    const read = await as(agent.token, "GET", `/kv/${key}`);
    expect(read.status).toBe(403);
    expect((await errorOf(read)).error).toBe("client_suspended");

    const who = await as(agent.token, "GET", "/whoami");
    expect(who.status).toBe(200);
    const whoBody = await who.json<{ suspended: { since: number } | null }>();
    expect(whoBody.suspended).toEqual({
      since: suspended.since,
      until: null,
      scope: "all",
    });
    expect(JSON.stringify(whoBody)).not.toContain("refunds");

    // The value written before stands; the refused write changed nothing.
    const value = await call(`/kv/${key}`);
    expect(await value.text()).toBe("v1");

    await resume(agent.name);
    const after = await as(agent.token, "PUT", `/kv/${key}`, "v3");
    expect(after.status).toBe(200);
    await after.body?.cancel();
    const whoAfter = await as(agent.token, "GET", "/whoami");
    expect(
      (await whoAfter.json<{ suspended: unknown }>()).suspended,
    ).toBeNull();
  });

  it("is an operator action: the admin token only, a valid name, a bounded reason", async () => {
    const agent = await createClient();
    const asData = await as(
      env.API_TOKEN,
      "POST",
      `/admin/clients/${agent.name}/suspend`,
    );
    expect(asData.status).toBe(401);
    await asData.body?.cancel();
    const asItself = await as(
      agent.token,
      "POST",
      `/admin/clients/${agent.name}/suspend`,
    );
    expect(asItself.status).toBe(401);
    await asItself.body?.cancel();
    for (const name of ["default", "admin", "Not_A_Name"]) {
      // semguard: -typescript/no-await-in-loop -- one refusal at a time
      const refused = await call(`/admin/clients/${name}/suspend`, {
        method: "POST",
      });
      expect(refused.status, name).toBe(400);
      // semguard: -typescript/no-await-in-loop -- as above
      await refused.body?.cancel();
    }
    const long = await callJson(
      "POST",
      `/admin/clients/${agent.name}/suspend`,
      {
        reason: "x".repeat(501),
      },
    );
    expect(long.status).toBe(400);
    await long.body?.cancel();
    const get = await call(`/admin/clients/${agent.name}/suspend`);
    expect(get.status).toBe(405);
    await get.body?.cancel();
  });

  it("suspends writes only, or until a time, and checks what it is given", async () => {
    const agent = await createClient();
    const key = unique("ks/w");
    const put = await as(agent.token, "PUT", `/kv/${key}`, "v1");
    expect(put.status).toBe(201);
    await put.body?.cancel();
    // Far off, so that it cannot end while the requests below run, however
    // slow the machine or many the shards (the rollback check's slice).
    const until = runtimeNow() + 3_600_000;
    const response = await callJson(
      "POST",
      `/admin/clients/${agent.name}/suspend`,
      { scope: "writes", until },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      client: agent.name,
      suspended: true,
      scope: "writes",
      until,
      exact: false,
      // Every shard was reached (I63).
      drained: true,
    });
    const write = await as(agent.token, "PUT", `/kv/${key}`, "v2");
    expect(write.status).toBe(403);
    expect((await errorOf(write)).error).toBe("client_suspended");
    // Reads go on: it may still look at what it did.
    const read = await as(agent.token, "GET", `/kv/${key}`);
    expect(read.status).toBe(200);
    expect(await read.text()).toBe("v1");
    const who = await as(agent.token, "GET", "/whoami");
    expect((await who.json<{ suspended: unknown }>()).suspended).toMatchObject({
      until,
      scope: "writes",
    });
    // At its end it lifts by itself: the same suspension, given a near one.
    const short = await callJson(
      "POST",
      `/admin/clients/${agent.name}/suspend`,
      { scope: "writes", forSeconds: 1 },
    );
    expect(short.status).toBe(200);
    const end = (await short.json<{ until: number }>()).until;
    expect(end).toBeLessThan(until);
    await clockPast(end + 20);
    const later = await as(agent.token, "PUT", `/kv/${key}`, "v3");
    expect(later.status).toBe(200);
    await later.body?.cancel();
    const whoLater = await as(agent.token, "GET", "/whoami");
    expect(
      (await whoLater.json<{ suspended: unknown }>()).suspended,
    ).toBeNull();

    for (const bad of [
      { scope: "reads" },
      { forSeconds: 0 },
      { forSeconds: 1.5 },
      { forSeconds: 400 * 24 * 3600 },
      { until: runtimeNow() - 1 },
      { until: "tomorrow" },
      { until: runtimeNow() + 60_000, forSeconds: 60 },
    ]) {
      // semguard: -typescript/no-await-in-loop -- one refusal at a time
      const refused = await callJson(
        "POST",
        `/admin/clients/${agent.name}/suspend`,
        bad,
      );
      expect(refused.status, JSON.stringify(bad)).toBe(400);
      // semguard: -typescript/no-await-in-loop -- as above
      await refused.body?.cancel();
    }
    // None of those suspended it.
    const still = await as(agent.token, "PUT", `/kv/${key}`, "v4");
    expect(still.status).toBe(200);
    await still.body?.cancel();
    // null is "no end" for either field (review: only `until` took it).
    const open = await callJson(
      "POST",
      `/admin/clients/${agent.name}/suspend`,
      { forSeconds: null, until: null },
    );
    expect(open.status, await open.clone().text()).toBe(200);
    expect((await open.json<{ until: number | null }>()).until).toBeNull();
  });

  it("filters the operator's view of the log by route, outcome and time", async () => {
    const agent = await createClient(undefined, { keys: ["ks/"] });
    const start = runtimeNow();
    const ok = await as(agent.token, "PUT", `/kv/${unique("ks/f")}`, "v");
    expect(ok.status).toBe(201);
    await ok.body?.cancel();
    const outside = await as(
      agent.token,
      "PUT",
      `/kv/${unique("other/f")}`,
      "v",
    );
    expect(outside.status).toBe(403);
    await outside.body?.cancel();
    const view = async (query: string): Promise<Entry[]> =>
      vi.waitFor(async () => {
        const response = await call(
          `/admin/clients/${agent.name}/activity?${query}`,
        );
        expect(response.status, await response.clone().text()).toBe(200);
        const body = await response.json<{ entries: Entry[] }>();
        expect(body.entries.length).toBeGreaterThan(0);
        return body.entries;
      });
    expect((await view("outcome=failed")).map((e) => e.status)).toEqual([403]);
    expect((await view("outcome=ok")).map((e) => e.status)).toEqual([201]);
    expect(
      (await view(`route=%2Fkv&since=${start}`)).map((e) => e.status),
    ).toEqual([403, 201]);
    for (const bad of ["outcome=maybe", "since=yesterday", "route=kv"]) {
      // semguard: -typescript/no-await-in-loop -- one refusal at a time
      const refused = await call(
        `/admin/clients/${agent.name}/activity?${bad}`,
      );
      expect(refused.status, bad).toBe(400);
      // semguard: -typescript/no-await-in-loop -- as above
      await refused.body?.cancel();
    }
  });

  it("refuses its minted tokens and its MCP tool calls", async () => {
    const agent = await createClient({ delegation: true });
    const mint = await as(
      agent.token,
      "POST",
      "/tokens",
      JSON.stringify({ label: "sub" }),
      { "content-type": "application/json" },
    );
    expect(mint.status).toBe(201);
    const child = (await mint.json<{ token: string }>()).token;
    await suspend(agent.name);

    const childWrite = await as(child, "PUT", `/kv/${unique("ks/c")}`, "v");
    expect(childWrite.status).toBe(403);
    expect((await errorOf(childWrite)).error).toBe("client_suspended");
    const childRead = await as(child, "GET", `/kv/${unique("ks/c")}`);
    expect(childRead.status).toBe(403);
    await childRead.body?.cancel();

    const tool = await as(
      agent.token,
      "POST",
      "/mcp",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "kv_put",
          arguments: { key: unique("ks/m"), value: "v" },
        },
      }),
      {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
    );
    expect(tool.status).toBe(200);
    const result = await tool.json<{
      result: { isError?: boolean; structuredContent: { error: string } };
    }>();
    expect(result.result.isError).toBe(true);
    expect(result.result.structuredContent.error).toBe("client_suspended");
    await resume(agent.name);
  });

  it("lets no write land after suspend answers on the exact path: each racing write is before it, and recorded, or refused", async () => {
    const agent = await createClient({ exactSuspension: true });
    const keys = Array.from({ length: 24 }, () => unique("ks/race"));
    const writes = keys.map((key, index) =>
      as(agent.token, "PUT", `/kv/${key}`, `v${index}`).then(async (r) => ({
        key,
        status: r.status,
        error: r.status >= 400 ? (await errorOf(r)).error : null,
      })),
    );
    const suspended = await suspend(agent.name);
    expect(suspended).toMatchObject({ exact: true, drained: true });
    expect(suspended.effectiveBy).not.toBeNull();
    // What exists the moment suspend has answered.
    const landed = async (): Promise<string[]> => {
      const found: string[] = [];
      for (const key of keys) {
        // semguard: -typescript/no-await-in-loop -- a few reads, in order
        const response = await call(`/kv/${key}`);
        if (response.status === 200) {
          found.push(key);
        }
        // semguard: -typescript/no-await-in-loop -- as above
        await response.body?.cancel();
      }
      return found;
    };
    const atSuspend = await landed();
    const outcomes = await Promise.all(writes);
    // Every write that succeeded had landed by then; every other was refused.
    for (const outcome of outcomes) {
      if (outcome.status === 201) {
        expect(atSuspend).toContain(outcome.key);
      } else {
        expect(outcome).toMatchObject({
          status: 403,
          error: "client_suspended",
        });
        expect(atSuspend).not.toContain(outcome.key);
      }
    }
    // And nothing more lands afterwards.
    // semguard: -tests-inject-time -- shows that nothing lands over an interval: there is no event to wait for
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await landed()).toEqual(atSuspend);
    const late = await as(agent.token, "PUT", `/kv/${unique("ks/late")}`, "v");
    expect(late.status).toBe(403);
    await late.body?.cancel();

    // Each write admitted before the suspension is in the log (repeats of
    // the same request coalesce into one entry with a count).
    const admitted = outcomes.filter((outcome) => outcome.status === 201);
    await resume(agent.name);
    await vi.waitFor(async () => {
      const page = await myActivity(agent.token, "?limit=100");
      const landedCount = page.entries
        .filter((entry) => entry.status === 201)
        .reduce((sum, entry) => sum + entry.count, 0);
      expect(landedCount).toBe(admitted.length);
    });
  });

  it("stops a cached-path client within the isolate's cache time, an exact one's writes at once", async () => {
    const suspendBehind = (name: string) =>
      // As from another isolate: this one's answer is not updated.
      budgetFor(env, budgetName(name)).gateSuspend(
        { reason: null, until: null, scope: "all" },
        0,
      );
    const cached = await createClient();
    const key = unique("ks/cache");
    const read = await as(cached.token, "GET", `/kv/${key}`);
    expect(read.status).toBe(404);
    await read.body?.cancel();
    await suspendBehind(cached.name);
    // Within the cache time this isolate still lets it through: reads and
    // writes alike.
    const staleRead = await as(cached.token, "GET", `/kv/${key}`);
    expect(staleRead.status).toBe(404);
    await staleRead.body?.cancel();
    const staleWrite = await as(cached.token, "PUT", `/kv/${key}`, "v");
    expect(staleWrite.status).toBe(201);
    await staleWrite.body?.cancel();
    const now = runtimeNow();
    vi.spyOn(Date, "now").mockReturnValue(now + SUSPENSION_CACHE_MS + 1);
    const freshRead = await as(cached.token, "GET", `/kv/${key}`);
    expect(freshRead.status).toBe(403);
    await freshRead.body?.cancel();
    const freshWrite = await as(cached.token, "PUT", `/kv/${key}`, "w");
    expect(freshWrite.status).toBe(403);
    await freshWrite.body?.cancel();
    vi.restoreAllMocks();

    // On the exact path a write is never served from the cache.
    const exact = await createClient({ exactSuspension: true });
    const warm = await as(exact.token, "GET", `/kv/${key}`);
    await warm.body?.cancel();
    await suspendBehind(exact.name);
    const write = await as(exact.token, "PUT", `/kv/${unique("ks/x")}`, "v");
    expect(write.status).toBe(403);
    expect((await errorOf(write)).error).toBe("client_suspended");
    await resume(exact.name);
    await resume(cached.name);
  });

  it("fails open on the cached path and closed on the exact path when the object is unreachable", async () => {
    const cached = await createClient();
    const exact = await createClient({ exactSuspension: true });
    const BUDGET = {
      getByName: () => {
        throw new Error("budget object unreachable");
      },
      idFromName: () => {
        throw new Error("budget object unreachable");
      },
      jurisdiction: () => BUDGET,
    };
    clearSuspensionCache();
    const send = (token: string, method: string) => {
      const request: WorkerRequest = new Request(
        `https://stratadb.test/kv/${unique("ks/open")}`,
        {
          method,
          headers: { authorization: `Bearer ${token}` },
          ...(method === "PUT" ? { body: "v" } : {}),
        },
      );
      return worker.fetch(
        request,
        envWith({ BUDGET }),
        createExecutionContext(),
      );
    };
    const cachedRead = await send(cached.token, "GET");
    expect(cachedRead.status).toBe(404);
    await cachedRead.body?.cancel();
    const cachedWrite = await send(cached.token, "PUT");
    expect(cachedWrite.status).toBe(201);
    await cachedWrite.body?.cancel();
    // Reads fail open on either path; the exact path's writes fail closed.
    const exactRead = await send(exact.token, "GET");
    expect(exactRead.status).toBe(404);
    await exactRead.body?.cancel();
    const exactWrite = await send(exact.token, "PUT");
    expect(exactWrite.status).toBe(503);
    expect((await errorOf(exactWrite)).error).toBe("unavailable");
  });

  it("lets a suspended client let go of what it holds, but take nothing new", async () => {
    const agent = await createClient({ delegation: true });
    const tag = `{${unique("ks-let")}}`;
    // A lease it holds, a queue item it claimed, a token it minted.
    const lease = await as(
      agent.token,
      "POST",
      `/leases/${tag}lease/acquire`,
      JSON.stringify({ holder: "agent", ttlMs: 60_000 }),
      { "content-type": "application/json", "idempotency-key": unique("la") },
    );
    expect(lease.status, await lease.clone().text()).toBe(200);
    const { token: fence } = await lease.json<{ token: string }>();
    const queue = `${tag}q`;
    for (const value of ["a", "b"]) {
      // semguard: -typescript/no-await-in-loop -- two items, in order
      const enqueued = await as(
        agent.token,
        "POST",
        `/queues/${queue}/items`,
        JSON.stringify({ value }),
        { "content-type": "application/json", "idempotency-key": unique("q") },
      );
      expect(enqueued.status, await enqueued.clone().text()).toBe(201);
      // semguard: -typescript/no-await-in-loop -- as above
      await enqueued.body?.cancel();
    }
    const claimed = await as(
      agent.token,
      "POST",
      `/queues/${queue}/claim`,
      JSON.stringify({ max: 2 }),
      { "content-type": "application/json", "idempotency-key": unique("c") },
    );
    expect(claimed.status, await claimed.clone().text()).toBe(200);
    const { items } = await claimed.json<{
      items: { id: string; claimToken: string }[];
    }>();
    expect(items).toHaveLength(2);
    const minted = await as(
      agent.token,
      "POST",
      "/tokens",
      JSON.stringify({ label: "sub" }),
      { "content-type": "application/json" },
    );
    expect(minted.status, await minted.clone().text()).toBe(201);
    const { id: childId } = await minted.json<{ id: string }>();

    await suspend(agent.name);
    const letGo = async (
      method: string,
      path: string,
      body?: unknown,
    ): Promise<number> => {
      const response = await as(
        agent.token,
        method,
        path,
        body === undefined ? undefined : JSON.stringify(body),
        {
          "content-type": "application/json",
          "idempotency-key": unique("let"),
        },
      );
      await response.body?.cancel();
      return response.status;
    };
    expect(
      await letGo("POST", `/leases/${tag}lease/release`, { token: fence }),
    ).toBe(200);
    expect(
      await letGo("POST", `/queues/${queue}/items/${items[0]!.id}/ack`, {
        claimToken: items[0]!.claimToken,
      }),
    ).toBe(200);
    expect(
      await letGo("POST", `/queues/${queue}/items/${items[1]!.id}/release`, {
        claimToken: items[1]!.claimToken,
      }),
    ).toBe(200);
    expect(await letGo("DELETE", `/tokens/${childId}`)).toBe(204);
    // Nothing new: a lease, a claim, an enqueue, a token.
    expect(
      await letGo("POST", `/leases/${tag}lease/acquire`, {
        holder: "agent",
        ttlMs: 60_000,
      }),
    ).toBe(403);
    expect(await letGo("POST", `/queues/${queue}/claim`, { max: 1 })).toBe(403);
    expect(await letGo("POST", "/tokens", { label: "again" })).toBe(403);
    await resume(agent.name);
  });

  it("outlives the client's deletion, while its token may still be accepted; created again, a name starts free; unknown names are 404", async () => {
    const agent = await createClient();
    const record = await env.CONFIG.get(`client:${agent.name}`);
    await suspend(agent.name);
    const deleted = await call(`/admin/clients/${agent.name}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(204);
    await deleted.body?.cancel();
    // Another isolate still holds the record for up to two minutes (N4):
    // modelled by putting it back, so the deleted token authenticates.
    await env.CONFIG.put(`client:${agent.name}`, record ?? "");
    clearClientCache();
    clearSuspensionCache();
    const stale = await as(
      agent.token,
      "PUT",
      `/kv/${unique("ks/stale")}`,
      "v",
    );
    expect(stale.status).toBe(403);
    await stale.body?.cancel();
    await env.CONFIG.delete(`client:${agent.name}`);
    clearClientCache();
    const again = await callJson("POST", "/admin/clients", {
      name: agent.name,
    });
    expect(again.status).toBe(201);
    const { token } = await again.json<{ token: string }>();
    const write = await as(token, "PUT", `/kv/${unique("ks/again")}`, "v");
    expect(write.status).toBe(201);
    await write.body?.cancel();

    const nobody = unique("nobody").toLowerCase().slice(0, 32);
    for (const [method, path] of [
      ["POST", `/admin/clients/${nobody}/suspend`],
      ["POST", `/admin/clients/${nobody}/resume`],
      ["GET", `/admin/clients/${nobody}/activity`],
    ] as const) {
      // semguard: -typescript/no-await-in-loop -- one at a time
      const response = await call(path, { method });
      expect(response.status, path).toBe(404);
      // semguard: -typescript/no-await-in-loop -- as above
      await response.body?.cancel();
    }
    // None of those made an object for the name.
    const stored = await runInDurableObject(
      budgetFor(env, budgetName(nobody)),
      (_instance, state) =>
        state.storage.sql
          .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
          .toArray().length,
    );
    expect(stored).toBe(0);
  });

  it("stays in force when a create under the client's name is refused", async () => {
    // Review: creating a client cleared the name's suspension before the
    // request was checked, so a refused create (the name is taken, or the
    // scope is not valid) let a suspended agent write again.
    for (const policy of [{ exactSuspension: true }, undefined]) {
      // semguard: -typescript/no-await-in-loop -- one client after another
      const agent = await createClient(policy);
      // semguard: -typescript/no-await-in-loop -- as above
      await suspend(agent.name, "runaway");
      for (const [body, status] of [
        [{ name: agent.name }, 409],
        [{ name: agent.name, scope: { keys: [] } }, 400],
      ] as const) {
        // semguard: -typescript/no-await-in-loop -- as above
        const refused = await callJson("POST", "/admin/clients", body);
        expect(refused.status).toBe(status);
        // semguard: -typescript/no-await-in-loop -- as above
        await refused.body?.cancel();
        clearSuspensionCache();
        // semguard: -typescript/no-await-in-loop -- as above
        const write = await as(
          agent.token,
          "PUT",
          `/kv/${unique("ks/held")}`,
          "v",
        );
        expect(write.status).toBe(403);
        // semguard: -typescript/no-await-in-loop -- as above
        expect((await errorOf(write)).error).toBe("client_suspended");
      }
    }
  });

  it("takes exactSuspension as a boolean in a client's policy, and shows it", async () => {
    const bad = await callJson("POST", "/admin/clients", {
      name: unique("kill").toLowerCase().slice(0, 32),
      policy: { exactSuspension: "yes" },
    });
    expect(bad.status).toBe(400);
    await bad.body?.cancel();
    const agent = await createClient({ exactSuspension: true });
    const whoami = await as(agent.token, "GET", "/whoami");
    expect(
      (await whoami.json<{ policy: { exactSuspension: boolean } }>()).policy
        .exactSuspension,
    ).toBe(true);
    const plain = await createClient();
    const other = await as(plain.token, "GET", "/whoami");
    expect(
      (await other.json<{ policy: { exactSuspension: boolean } }>()).policy
        .exactSuspension,
    ).toBe(false);
  });

  it("tells a suspended write with an Idempotency-Key that an earlier attempt may have landed", async () => {
    const agent = await createClient();
    await suspend(agent.name);
    const keyed = await as(agent.token, "PUT", `/kv/${unique("ks/k")}`, "v", {
      "idempotency-key": unique("idem"),
    });
    expect(keyed.status).toBe(403);
    const body = await errorOf(keyed);
    expect(body.reason).toContain(
      "earlier attempt with the same Idempotency-Key",
    );
    const bare = await as(agent.token, "PUT", `/kv/${unique("ks/k")}`, "v");
    expect((await errorOf(bare)).reason).toContain("nothing was done");
    await resume(agent.name);
  });
});

describe("the activity log", () => {
  it("records each write of a client by route name, never by key, and pages it", async () => {
    const agent = await createClient();
    const key = unique("secret-key/ks");
    const put = await as(agent.token, "PUT", `/kv/${key}`, "secret-value", {
      "x-request-id": "agent-step-1",
      "idempotency-key": "idem-k1",
    });
    expect(put.status).toBe(201);
    await put.body?.cancel();
    const refused = await as(agent.token, "PUT", `/kv/${key}`, "v", {
      "if-match": '"999"',
    });
    expect(refused.status).toBe(412);
    await refused.body?.cancel();
    const read = await as(agent.token, "GET", `/kv/${key}`);
    await read.body?.cancel();

    await vi.waitFor(async () => {
      expect((await myActivity(agent.token)).entries).toHaveLength(2);
    });
    const page = await myActivity(agent.token);
    expect(page.recorded).toBe(true);
    const [second, first] = page.entries;
    expect(first).toMatchObject({
      route: "/kv",
      method: "PUT",
      status: 201,
      error: null,
      outcome: "done",
      clientRequestId: "agent-step-1",
      keys: 1,
      tokenId: null,
      grantId: null,
    });
    expect(first!.idempotencyKeyRef).toMatch(/^[0-9a-f]{16}$/);
    expect(second).toMatchObject({
      status: 412,
      error: "precondition_failed",
    });
    const text = JSON.stringify(page);
    expect(text).not.toContain("secret-key");
    expect(text).not.toContain("secret-value");
    expect(text).not.toContain("idem-k1");

    const one = await myActivity(agent.token, "?limit=1");
    expect(one.entries).toHaveLength(1);
    expect(one.cursor).not.toBeNull();
    const older = await myActivity(
      agent.token,
      `?limit=1&cursor=${one.cursor}`,
    );
    expect(older.entries[0]?.seq).toBe(first!.seq);
    for (const bad of ["?limit=0", "?limit=101", "?cursor=abc", "?cursor=0"]) {
      // semguard: -typescript/no-await-in-loop -- one refusal at a time
      const response = await as(agent.token, "GET", `/me/activity${bad}`);
      expect(response.status, bad).toBe(400);
      // semguard: -typescript/no-await-in-loop -- as above
      await response.body?.cancel();
    }
    expect(routeNameOf("/me/activity")).toBe("/me/activity");
  });

  it("shows a minted token its own entries, and the operator everything with the reason", async () => {
    const agent = await createClient({ delegation: true });
    const mint = await as(
      agent.token,
      "POST",
      "/tokens",
      JSON.stringify({ label: "sub" }),
      { "content-type": "application/json" },
    );
    const minted = await mint.json<{ token: string; id: string }>();
    const own = await as(agent.token, "PUT", `/kv/${unique("ks/p")}`, "v");
    await own.body?.cancel();
    const sub = await as(minted.token, "PUT", `/kv/${unique("ks/s")}`, "v");
    expect(sub.status).toBe(201);
    await sub.body?.cancel();

    await vi.waitFor(async () => {
      expect((await myActivity(agent.token)).entries).toHaveLength(3);
    });
    const subPage = await myActivity(minted.token);
    expect(subPage.entries).toHaveLength(1);
    expect(subPage.entries[0]).toMatchObject({
      tokenId: minted.id,
      auth: "delegated-token",
    });

    await suspend(agent.name, "investigating");
    const admin = await call(`/admin/clients/${agent.name}/activity?limit=10`);
    expect(admin.status).toBe(200);
    const adminBody = await admin.json<{
      client: string;
      entries: Entry[];
      suspension: { since: number; reason: string | null };
    }>();
    expect(adminBody.client).toBe(agent.name);
    expect(adminBody.entries.map((entry) => entry.route)).toEqual([
      "/kv",
      "/kv",
      "/tokens",
    ]);
    expect(adminBody.suspension.reason).toBe("investigating");
    const filtered = await call(
      `/admin/clients/${agent.name}/activity?token=${minted.id}`,
    );
    expect((await filtered.json<{ entries: Entry[] }>()).entries).toHaveLength(
      1,
    );
    const badFilter = await call(
      `/admin/clients/${agent.name}/activity?token=nope`,
    );
    expect(badFilter.status).toBe(400);
    await badFilter.body?.cancel();
    // A suspended client cannot read its log; /whoami tells it why.
    const refused = await as(agent.token, "GET", "/me/activity");
    expect(refused.status).toBe(403);
    await refused.body?.cancel();
    await resume(agent.name);
  });

  it("does not record the shared API token, and answers my_activity over MCP", async () => {
    const put = await call(`/kv/${unique("ks/d")}`, {
      method: "PUT",
      body: "v",
    });
    await put.body?.cancel();
    expect(await myActivity(env.API_TOKEN)).toEqual({
      entries: [],
      cursor: null,
      recorded: false,
    });

    const agent = await createClient();
    const write = await as(agent.token, "PUT", `/kv/${unique("ks/m")}`, "v");
    await write.body?.cancel();
    await vi.waitFor(async () => {
      expect((await myActivity(agent.token)).entries).toHaveLength(1);
    });
    const tool = await as(
      agent.token,
      "POST",
      "/mcp",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "my_activity", arguments: { limit: 5 } },
      }),
      {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
    );
    const result = await tool.json<{
      result: { structuredContent: { entries: Entry[]; recorded: boolean } };
    }>();
    expect(result.result.structuredContent.recorded).toBe(true);
    expect(result.result.structuredContent.entries[0]).toMatchObject({
      route: "/kv",
      status: 201,
    });
  });
});
