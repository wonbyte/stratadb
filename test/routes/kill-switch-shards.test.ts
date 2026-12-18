/**
 * The kill switch on the shards (src/shard/suspensions.ts,
 * src/directory/suspensions.ts, THREAT-MODEL.md I63): a suspension the
 * client's object hands over reaches every shard before `suspend`
 * answers, and each shard refuses the client's writes itself, whatever
 * an isolate's cached answer says; a resume is handed over the same way;
 * a dry run, a read and a cleanup answer as before. The Worker-side gate
 * is in kill-switch.test.ts.
 */
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { budgetFor, budgetName } from "../../src/budget/budget";
import {
  clearSuspensionCache,
  rememberFreeForTests,
} from "../../src/worker/gate";
import { clearClientCache } from "../../src/worker/clients";
import { DRY_RUN_HEADER } from "../../src/worker/dry-run";
import {
  callAnonymous,
  callJson,
  unique,
  uniqueOnShard,
  type ErrorBody,
} from "../support/helpers";

afterEach(() => {
  vi.restoreAllMocks();
  clearClientCache();
  clearSuspensionCache();
});

interface Client {
  readonly name: string;
  readonly token: string;
}

async function createClient(policy?: unknown): Promise<Client> {
  const name = unique("kss").toLowerCase().slice(0, 32);
  const response = await callJson("POST", "/admin/clients", { name, policy });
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
    headers: {
      authorization: `Bearer ${token}`,
      ...(body?.startsWith("{") === true
        ? { "content-type": "application/json" }
        : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body }),
  });
}

async function status(response: Response): Promise<[number, string | null]> {
  const text = await response.text();
  if (response.status < 400) {
    return [response.status, null];
  }
  return [response.status, (JSON.parse(text) as ErrorBody).error];
}

/**
 * Suspends as an operator's call served by another isolate would: this
 * isolate's cached answer still says the client is free, so whatever
 * refuses its writes now is the shards.
 */
function suspendElsewhere(
  name: string,
  scope: "all" | "writes" = "all",
): ReturnType<ReturnType<typeof budgetFor>["gateSuspend"]> {
  return budgetFor(env, budgetName(name)).gateSuspend(
    { reason: null, until: null, scope },
    0,
    name,
  );
}

function resumeElsewhere(
  name: string,
): ReturnType<ReturnType<typeof budgetFor>["gateLift"]> {
  return budgetFor(env, budgetName(name)).gateLift(name);
}

describe("a suspension on the shards", () => {
  it("refuses a cached-path client's writes at once on every shard, whatever the isolate's answer", async () => {
    const agent = await createClient();
    const key = unique("kss/a");
    // Warm this isolate's answer: not suspended, trusted for 10 s.
    expect(
      await status(await as(agent.token, "PUT", `/kv/${key}`, "v1")),
    ).toEqual([201, null]);
    const outcome = await suspendElsewhere(agent.name);
    expect(outcome.shards).toMatchObject({ pending: 0, inDoubt: 0 });
    expect(outcome.shards?.reached).toBe(outcome.shards?.shards);
    expect(outcome.shards?.shards).toBeGreaterThan(0);

    // Every kind of write, on whichever shard, is refused by the shard.
    const left = uniqueOnShard("kss-l", "shard-0");
    const right = uniqueOnShard("kss-r", "shard-1");
    const refused: [string, string, string?][] = [
      ["PUT", `/kv/${key}`, "v2"],
      ["DELETE", `/kv/${key}`],
      [
        "POST",
        "/transactions/commit",
        JSON.stringify({
          writes: [
            { key: left, value: "x" },
            { key: right, value: "y" },
          ],
        }),
      ],
      [
        "POST",
        "/transactions/commit",
        JSON.stringify({ writes: [{ key: `${key}-t`, value: "x" }] }),
      ],
      ["PUT", `/ledger/accounts/${unique("kss-acct")}`, "{}"],
      [
        "POST",
        `/leases/${unique("kss-lease")}/acquire`,
        JSON.stringify({ holder: "h", ttlMs: 60_000 }),
      ],
      [
        "POST",
        `/queues/${unique("kss-q")}/items`,
        JSON.stringify({ value: "v" }),
      ],
    ];
    for (const [method, path, body] of refused) {
      expect(
        await status(
          await as(agent.token, method, path, body, {
            "idempotency-key": unique("kss-idem"),
          }),
        ),
        `${method} ${path}`,
      ).toEqual([403, "client_suspended"]);
    }
    // Nothing landed: the value written before stands.
    const value = await callAnonymous(`/kv/${key}`, {
      headers: { authorization: `Bearer ${env.API_TOKEN}` },
    });
    expect(await value.text()).toBe("v1");

    // A resume handed over the same way lets it write again at once.
    const lifted = await resumeElsewhere(agent.name);
    expect(lifted.was).toBe(true);
    expect(lifted.shards).toMatchObject({ pending: 0 });
    expect(
      await status(await as(agent.token, "PUT", `/kv/${key}`, "v3")),
    ).toEqual([200, null]);
  });

  it("refuses its minted tokens' writes, answers a dry run and a read as before, and lets go of a lease", async () => {
    const agent = await createClient({ delegation: true });
    const minting = await as(
      agent.token,
      "POST",
      "/tokens",
      JSON.stringify({ label: "child", ttlSeconds: 600 }),
    );
    expect(minting.status, await minting.clone().text()).toBe(201);
    const child = (await minting.json<{ token: string }>()).token;
    const lease = unique("kss-lease");
    const acquired = await as(
      agent.token,
      "POST",
      `/leases/${lease}/acquire`,
      JSON.stringify({ holder: "h", ttlMs: 60_000 }),
    );
    expect(acquired.status).toBe(200);
    const fencingToken = (await acquired.json<{ token: number }>()).token;
    const key = unique("kss/b");
    expect(await status(await as(child, "PUT", `/kv/${key}`, "v"))).toEqual([
      201,
      null,
    ]);

    await suspendElsewhere(agent.name, "writes");
    // The minted token's writes are its client's (`by`).
    expect(await status(await as(child, "PUT", `/kv/${key}`, "w"))).toEqual([
      403,
      "client_suspended",
    ]);
    // A dry run rehearses, as before: no shard refuses a rehearsal.
    expect(
      await status(
        await as(agent.token, "PUT", `/kv/${key}`, "w", {
          [DRY_RUN_HEADER]: "true",
        }),
      ),
    ).toEqual([200, null]);
    // Reads go on (a suspension of writes only).
    expect(await status(await as(agent.token, "GET", `/kv/${key}`))).toEqual([
      200,
      null,
    ]);
    // Letting go of what it holds is not refused.
    expect(
      await status(
        await as(
          agent.token,
          "POST",
          `/leases/${lease}/release`,
          JSON.stringify({ token: fencingToken }),
        ),
      ),
    ).toEqual([200, null]);
    await resumeElsewhere(agent.name);
  });

  it("keeps the newest version: an older suspension handed late does not come back", async () => {
    const agent = await createClient();
    const suspended = await suspendElsewhere(agent.name);
    await resumeElsewhere(agent.name);
    const version = suspended.version ?? 0;
    expect(version).toBeGreaterThan(0);
    // The suspension's hand-over arrives again, after the resume's.
    const late = await env.DIRECTORY.getByName("directory").setClientSuspension(
      {
        client: agent.name,
        version,
        since: suspended.since,
        until: null,
        scope: "all",
      },
    );
    expect(late.pending).toBe(0);
    expect(
      await status(await as(agent.token, "PUT", `/kv/${unique("kss/c")}`, "v")),
    ).toEqual([201, null]);
  });

  it("answers the operator's suspend with the hand-over, drained on the cached path", async () => {
    const agent = await createClient();
    const response = await callJson(
      "POST",
      `/admin/clients/${agent.name}/suspend`,
      {},
    );
    expect(response.status).toBe(200);
    const body = await response.json<{
      drained: boolean;
      exact: boolean;
      shards: { pending: number; inDoubt: number } | null;
    }>();
    expect(body).toMatchObject({
      drained: true,
      exact: false,
      shards: { pending: 0, inDoubt: 0 },
    });
    const resumed = await callJson(
      "POST",
      `/admin/clients/${agent.name}/resume`,
      {},
    );
    expect(await resumed.json()).toMatchObject({
      wasSuspended: true,
      shards: { pending: 0 },
    });
  });

  it("hands the shards a change made by code that hands nothing over (a rollback)", async () => {
    const agent = await createClient();
    const key = unique("kss/rb");
    await suspendElsewhere(agent.name);
    expect(
      await status(await as(agent.token, "PUT", `/kv/${key}`, "v")),
    ).toEqual([403, "client_suspended"]);
    // The release before the shards' check resumes it: it clears the
    // object's row and hands nothing over, so the shards still refuse.
    const stub = budgetFor(env, budgetName(agent.name));
    await runInDurableObject(stub, (instance, state) => {
      state.storage.sql.exec("DELETE FROM suspension WHERE id = 1");
      // This release starts again on that storage: a new instance.
      Reflect.set(instance, "reconciled", false);
      Reflect.set(instance, "reconciledNamed", false);
    });
    clearSuspensionCache();
    expect(
      await status(await as(agent.token, "PUT", `/kv/${key}`, "v")),
    ).toEqual([403, "client_suspended"]);
    // The next call to the object finds the change, and its alarm hands
    // it over: the client writes again.
    expect(await stub.gateSuspension()).toBeNull();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(
      await status(await as(agent.token, "PUT", `/kv/${key}`, "v")),
    ).toEqual([201, null]);
  });

  it("hands the shards a suspension that stood before the shards' check, once the client's request names it", async () => {
    const agent = await createClient();
    const key = unique("kss/pre");
    const stub = budgetFor(env, budgetName(agent.name));
    // The object's schema, as a release before the shards' check made
    // it: nothing handed over (no name given).
    await stub.gateSuspend({ reason: null, until: null, scope: "all" }, 0);
    await stub.gateResume();
    // A release before the shards' check suspended it: a row in the
    // object, nothing handed over, no version.
    await runInDurableObject(stub, (instance, state) => {
      state.storage.sql.exec("DELETE FROM suspension_push");
      state.storage.sql.exec(
        "INSERT INTO suspension (id, since, reason, until, scope) VALUES (1, 1, NULL, NULL, 'all')",
      );
      // This release starts on that storage: a new instance.
      Reflect.set(instance, "reconciled", false);
      Reflect.set(instance, "reconciledNamed", false);
    });
    clearSuspensionCache();
    // The client's request asks its object, naming it: refused there.
    expect(
      await status(await as(agent.token, "PUT", `/kv/${key}`, "v")),
    ).toEqual([403, "client_suspended"]);
    // Its alarm hands the suspension over: an isolate that still takes
    // the client for free is stopped by the shards.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    rememberFreeForTests(agent.name);
    expect(
      await status(await as(agent.token, "PUT", `/kv/${key}`, "v")),
    ).toEqual([403, "client_suspended"]);
  });
});
