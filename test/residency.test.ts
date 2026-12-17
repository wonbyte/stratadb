/**
 * Data residency (src/residency.ts): the jurisdiction setting, the stubs
 * taken in it, the recorded jurisdiction that refuses a change, the read
 * cache kept off, and objects of an earlier jurisdiction holding their
 * alarms.
 *
 * workerd implements no jurisdictions: `namespace.jurisdiction("eu")`
 * returns a namespace whose every call throws "Jurisdiction restrictions
 * are not implemented in workerd". So the Worker is called with an env
 * whose namespaces are doubles: `jurisdiction(j)` records `j` and returns
 * the real namespace, and everything else is the real one. That checks
 * that every stub the Worker takes goes through the jurisdiction, and runs
 * the real objects behind it. The objects themselves run with the env of
 * cloudflare.config.ts (no jurisdiction), which reaches the same local objects.
 */

import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DomainError } from "../src/errors";
import worker from "../src/index";
import { JURISDICTIONS, parseJurisdiction } from "../src/jurisdiction";
import {
  clearResidencyCache,
  coordinatorStub,
  directoryStub,
  holdIfStranded,
  inConfiguredJurisdiction,
  requireResidency,
  RESIDENCY_KV_KEY,
  shardStub,
  STRANDED_ALARM_DELAY_MS,
} from "../src/residency";
import { clearMapCache } from "../src/router";
import { SHARD_MAP_KV_KEY } from "../src/shard-map";
import { unique, uniqueOnShard } from "./helpers";

type WorkerRequest = Parameters<typeof worker.fetch>[0];

/** The jurisdictions each namespace double was asked for. */
interface Asked {
  SHARD: string[];
  DIRECTORY: string[];
  COORDINATOR: string[];
}

/** A namespace whose `jurisdiction(j)` records `j` and returns itself. */
function recording<T extends DurableObjectNamespace<never>>(
  namespace: T,
  asked: string[],
): T {
  return new Proxy(namespace, {
    get(target, property) {
      if (property === "jurisdiction") {
        return (jurisdiction: string) => {
          asked.push(jurisdiction);
          return target;
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The test env with `JURISDICTION` set and recording namespaces. */
function envIn(jurisdiction: string): { env: Cloudflare.Env; asked: Asked } {
  const asked: Asked = { SHARD: [], DIRECTORY: [], COORDINATOR: [] };
  return {
    asked,
    env: {
      ...env,
      JURISDICTION: jurisdiction,
      SHARD: recording(env.SHARD as never, asked.SHARD),
      DIRECTORY: recording(env.DIRECTORY as never, asked.DIRECTORY),
      COORDINATOR: recording(env.COORDINATOR as never, asked.COORDINATOR),
    } as unknown as Cloudflare.Env,
  };
}

/** Sends a request through the Worker with `workerEnv`. */
async function send(
  workerEnv: Cloudflare.Env,
  path: string,
  init: RequestInit = {},
  token: string | null = env.API_TOKEN,
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (token !== null) {
    headers.set("authorization", `Bearer ${token}`);
  }
  const request = new Request(`https://stratadb.test${path}`, {
    ...init,
    headers,
  }) as WorkerRequest;
  return worker.fetch(request, workerEnv, createExecutionContext());
}

function sendJson(
  workerEnv: Cloudflare.Env,
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return send(workerEnv, path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function errorOf(response: Response): Promise<string> {
  return (await response.json<{ error: string }>()).error;
}

/** A deployment that has never served a request: no record, no map. */
async function forgetDeployment(): Promise<void> {
  await env.CONFIG.delete(RESIDENCY_KV_KEY);
  await env.SHARD_MAP.delete(SHARD_MAP_KV_KEY);
  clearResidencyCache();
  clearMapCache();
}

beforeEach(forgetDeployment);
afterEach(forgetDeployment);

describe("the JURISDICTION setting", () => {
  it("is none when empty or absent", () => {
    expect(parseJurisdiction("")).toBeNull();
    expect(parseJurisdiction(undefined)).toBeNull();
  });

  it.each(JURISDICTIONS)("takes %s", (jurisdiction) => {
    expect(parseJurisdiction(jurisdiction)).toBe(jurisdiction);
  });

  it.each(["EU", " eu", "fedramp-high", "mars", 1])(
    "refuses %s as misconfigured",
    (value) => {
      expect(() => parseJurisdiction(value)).toThrow(DomainError);
      try {
        parseJurisdiction(value);
      } catch (error) {
        expect((error as DomainError).code).toBe("misconfigured");
      }
    },
  );
});

describe("stubs", () => {
  it("are taken in the configured jurisdiction", () => {
    const { env: eu, asked } = envIn("eu");
    const shard = shardStub(eu, "shard-0");
    const directory = directoryStub(eu);
    const coordinator = coordinatorStub(eu, "pool#0");
    expect(asked).toEqual({
      SHARD: ["eu"],
      DIRECTORY: ["eu"],
      COORDINATOR: ["eu"],
    });
    // The double returns the real namespace: the same objects.
    expect(shard.id.equals(env.SHARD.idFromName("shard-0"))).toBe(true);
    expect(directory.id.equals(env.DIRECTORY.idFromName("directory"))).toBe(
      true,
    );
    expect(coordinator.id.equals(env.COORDINATOR.idFromName("pool#0"))).toBe(
      true,
    );
  });

  it("are taken from the namespace itself with no jurisdiction", () => {
    const { env: none, asked } = envIn("");
    shardStub(none, "shard-0");
    directoryStub(none);
    coordinatorStub(none, "pool#0");
    expect(asked).toEqual({ SHARD: [], DIRECTORY: [], COORDINATOR: [] });
  });

  it("are never taken with an invalid jurisdiction", () => {
    const { env: bad, asked } = envIn("mars");
    expect(() => shardStub(bad, "shard-0")).toThrow(DomainError);
    expect(() => directoryStub(bad)).toThrow(DomainError);
    expect(() => coordinatorStub(bad, "pool#0")).toThrow(DomainError);
    expect(asked).toEqual({ SHARD: [], DIRECTORY: [], COORDINATOR: [] });
  });

  it("are only ever the real namespace in workerd", () => {
    // Why the doubles: workerd has no jurisdictions. If this starts to
    // fail, the tests can use real jurisdictions instead.
    expect(() => env.SHARD.jurisdiction("eu").idFromName("x")).toThrow(
      /not implemented/,
    );
  });
});

describe("a deployment with a jurisdiction", () => {
  it("round-trips key-value data through stubs in it", async () => {
    const { env: eu, asked } = envIn("eu");
    const path = `/kv/${unique("eu-key")}`;
    const put = await send(eu, path, { method: "PUT", body: "hello" });
    expect(put.status).toBe(201);
    const got = await send(eu, path);
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("hello");
    expect(asked.SHARD.length).toBeGreaterThan(0);
    expect(new Set([...asked.SHARD, ...asked.DIRECTORY])).toEqual(
      new Set(["eu"]),
    );
    expect(await env.CONFIG.get(RESIDENCY_KV_KEY, "json")).toEqual({
      jurisdiction: "eu",
    });
  });

  it("moves money through coordinators in it", async () => {
    const { env: eu, asked } = envIn("eu");
    const bank = uniqueOnShard("bank", "shard-0");
    const alice = uniqueOnShard("alice", "shard-1");
    for (const [id, kind] of [
      [bank, "system"],
      [alice, "user"],
    ]) {
      const created = await sendJson(eu, "PUT", `/ledger/accounts/${id}`, {
        kind,
      });
      expect(created.status).toBe(201);
    }
    const transfer = await sendJson(
      eu,
      "POST",
      "/ledger/transfers",
      { fromAccount: bank, toAccount: alice, amount: 250 },
      { "idempotency-key": unique("eu-transfer") },
    );
    expect(transfer.ok).toBe(true);
    const account = await send(eu, `/ledger/accounts/${alice}`);
    expect(await account.json()).toMatchObject({ balance: 250 });
    expect(asked.COORDINATOR).toContain("eu");
    expect(new Set(asked.COORDINATOR)).toEqual(new Set(["eu"]));
  });

  it("reads past the read cache", async () => {
    const { env: eu } = envIn("eu");
    const path = `/kv/${unique("eu-cache")}`;
    await (await send(eu, path, { method: "PUT", body: "v" })).body?.cancel();
    for (let read = 0; read < 3; read++) {
      const got = await send(eu, path);
      expect(got.headers.get("x-stratadb-cache")).toBe("bypass");
      await got.body?.cancel();
    }
    // With none, the same read goes through the cache.
    const { env: none } = envIn("");
    await env.CONFIG.put(
      RESIDENCY_KV_KEY,
      JSON.stringify({ jurisdiction: "none" }),
    );
    clearResidencyCache();
    const plain = await send(none, path);
    expect(plain.headers.get("x-stratadb-cache")).not.toBe("bypass");
    await plain.body?.cancel();
  });

  it("reports its jurisdiction on /health", async () => {
    const { env: eu } = envIn("eu");
    const health = await send(eu, "/health", {}, null);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({
      status: "ok",
      jurisdiction: "eu",
    });
  });
});

describe("a change of jurisdiction", () => {
  it("is refused once the data is in another", async () => {
    await env.CONFIG.put(
      RESIDENCY_KV_KEY,
      JSON.stringify({ jurisdiction: "none" }),
    );
    const { env: eu, asked } = envIn("eu");
    const refused = await send(eu, `/kv/${unique("moved")}`, {
      method: "PUT",
      body: "x",
    });
    expect(refused.status).toBe(503);
    expect(await errorOf(refused)).toBe("misconfigured");
    // Nothing reached an object.
    expect(asked).toEqual({ SHARD: [], DIRECTORY: [], COORDINATOR: [] });
    // Admin routes too: they reach the same objects.
    const admin = await send(eu, "/admin/status", {}, env.ADMIN_TOKEN);
    expect(admin.status).toBe(503);
    expect(await errorOf(admin)).toBe("misconfigured");
    // And /health says so, once this isolate has seen it.
    const health = await send(eu, "/health", {}, null);
    expect(health.status).toBe(503);
    expect(await health.json()).toMatchObject({ status: "misconfigured" });
  });

  it("is refused back to none", async () => {
    await env.CONFIG.put(
      RESIDENCY_KV_KEY,
      JSON.stringify({ jurisdiction: "eu" }),
    );
    const { env: none } = envIn("");
    const refused = await send(none, `/kv/${unique("back")}`);
    expect(refused.status).toBe(503);
    expect(await errorOf(refused)).toBe("misconfigured");
  });

  it("is refused for data from before the record", async () => {
    // A published shard map and no record: data written by an earlier
    // version, which knew no jurisdiction.
    await env.SHARD_MAP.put(SHARD_MAP_KV_KEY, "{}");
    const { env: eu } = envIn("eu");
    const refused = await send(eu, `/kv/${unique("old")}`);
    expect(refused.status).toBe(503);
    expect(await errorOf(refused)).toBe("misconfigured");
    // Nothing is recorded: the record is not guessed.
    expect(await env.CONFIG.get(RESIDENCY_KV_KEY)).toBeNull();
  });

  it("is no change for such data with none configured", async () => {
    await env.SHARD_MAP.put(SHARD_MAP_KV_KEY, "{}");
    const { env: none } = envIn("");
    await requireResidency(none);
    expect(await env.CONFIG.get(RESIDENCY_KV_KEY, "json")).toEqual({
      jurisdiction: "none",
    });
  });

  it("is refused while the record is unreadable", async () => {
    await env.CONFIG.put(RESIDENCY_KV_KEY, "not json");
    const { env: none } = envIn("");
    await expect(requireResidency(none)).rejects.toMatchObject({
      code: "misconfigured",
    });
    expect(await env.CONFIG.get(RESIDENCY_KV_KEY)).toBe("not json");
  });

  it("is checked again after a refusal", async () => {
    await env.CONFIG.put(
      RESIDENCY_KV_KEY,
      JSON.stringify({ jurisdiction: "us" }),
    );
    const { env: eu } = envIn("eu");
    await expect(requireResidency(eu)).rejects.toMatchObject({
      code: "misconfigured",
    });
    // Corrected by the operator: seen once the refusal has been
    // remembered long enough (the cache is cleared here instead).
    await env.CONFIG.put(
      RESIDENCY_KV_KEY,
      JSON.stringify({ jurisdiction: "eu" }),
    );
    clearResidencyCache();
    await requireResidency(eu);
  });

  it("fails closed when the record cannot be read", async () => {
    const broken = {
      ...env,
      CONFIG: {
        get: () => Promise.reject(new Error("KV is down")),
        put: () => Promise.reject(new Error("KV is down")),
      },
    } as unknown as Cloudflare.Env;
    await expect(requireResidency(broken)).rejects.toMatchObject({
      code: "unavailable",
    });
  });
});

describe("an invalid jurisdiction", () => {
  it("refuses every request but /health, which reports it", async () => {
    const { env: bad, asked } = envIn("mars");
    const health = await send(bad, "/health", {}, null);
    expect(health.status).toBe(503);
    expect(await health.json()).toMatchObject({ status: "misconfigured" });
    const refused = await send(bad, `/kv/${unique("mars")}`);
    expect(refused.status).toBe(503);
    expect(await errorOf(refused)).toBe("misconfigured");
    expect(asked).toEqual({ SHARD: [], DIRECTORY: [], COORDINATOR: [] });
    expect(await env.CONFIG.get(RESIDENCY_KV_KEY)).toBeNull();
  });
});

describe("an object outside the configured jurisdiction", () => {
  it("is told apart by its own id", () => {
    const { env: eu } = envIn("eu");
    const { env: none } = envIn("");
    const { env: bad } = envIn("mars");
    expect(inConfiguredJurisdiction(eu, "eu")).toBe(true);
    expect(inConfiguredJurisdiction(eu, undefined)).toBe(false);
    expect(inConfiguredJurisdiction(none, undefined)).toBe(true);
    expect(inConfiguredJurisdiction(none, "eu")).toBe(false);
    expect(inConfiguredJurisdiction(bad, undefined)).toBe(false);
  });

  it("holds its alarm for later instead of acting", async () => {
    const { env: eu } = envIn("eu");
    const alarms: number[] = [];
    const ctx = {
      id: { jurisdiction: undefined },
      storage: {
        setAlarm: (at: number) => {
          alarms.push(at);
          return Promise.resolve();
        },
      },
    } as unknown as DurableObjectState;
    const before = Date.now();
    const held = await holdIfStranded(ctx, eu);
    expect(held).not.toBeNull();
    expect(held).toBeGreaterThanOrEqual(before + STRANDED_ALARM_DELAY_MS);
    expect(alarms).toEqual([held]);
    const { env: none } = envIn("");
    expect(await holdIfStranded(ctx, none)).toBeNull();
    expect(alarms).toHaveLength(1);
  });

  it.each(["SHARD", "DIRECTORY", "COORDINATOR"] as const)(
    "%s holds its alarm",
    async (binding) => {
      const stub = env[binding].getByName(unique(`stranded-${binding}`));
      await runInDurableObject(stub, async (instance, state) => {
        // The object runs with an env that names a jurisdiction its id
        // (none, in workerd) is not in.
        Object.defineProperty(instance, "env", {
          value: { ...env, JURISDICTION: "eu" },
        });
        const before = Date.now();
        await (instance as unknown as { alarm(): Promise<void> }).alarm();
        expect(await state.storage.getAlarm()).toBeGreaterThanOrEqual(
          before + STRANDED_ALARM_DELAY_MS,
        );
      });
    },
  );
});
