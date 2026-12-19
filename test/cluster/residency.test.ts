/**
 * Data residency (src/cluster/residency.ts): the jurisdiction setting, the stubs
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "../../src/core/errors";
import worker from "../../src/index";
import {
  clearConfigCache,
  CONFIG_KV_KEY,
  DEFAULT_CONFIG,
} from "../../src/core/config";
import { JURISDICTIONS, parseJurisdiction } from "../../src/core/jurisdiction";
import {
  clearResidencyCache,
  coordinatorStub,
  directoryStub,
  holdIfStranded,
  type ObjectIds,
  requireResidency,
  RESIDENCY_KV_KEY,
  RESIDENCY_RECHECK_MS,
  shardStub,
  STRANDED_ALARM_DELAY_MS,
  STRANDED_GRACE_MS,
  STRANDED_SHORT_DELAY_MS,
  STRANDED_SINCE_KEY,
} from "../../src/cluster/residency";
import type { Coordinator } from "../../src/coordinator/coordinator";
import type { Directory } from "../../src/directory/directory";
import { clearMapCache } from "../../src/cluster/router";
import type { Shard } from "../../src/shard/shard";
import { SHARD_MAP_KV_KEY } from "../../src/cluster/shard-map";
import { envWith, unique, uniqueOnShard } from "../support/helpers";
import { runtimeNow } from "../support/clock";

/** The jurisdictions each namespace double was asked for. */
interface Asked {
  SHARD: string[];
  DIRECTORY: string[];
  COORDINATOR: string[];
}

/** A namespace whose `jurisdiction(j)` records `j` and returns itself. */
function recording<T extends object>(namespace: T, asked: string[]): T {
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
    env: envWith({
      JURISDICTION: jurisdiction,
      SHARD: recording(env.SHARD, asked.SHARD),
      DIRECTORY: recording(env.DIRECTORY, asked.DIRECTORY),
      COORDINATOR: recording(env.COORDINATOR, asked.COORDINATOR),
    }),
  };
}

/** Sends a request through the Worker with `workerEnv`. */
async function send(
  workerEnv: Cloudflare.Env,
  path: string,
  init: RequestInit<IncomingRequestCfProperties> = {},
  token: string | null = env.API_TOKEN,
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (token !== null) {
    headers.set("authorization", `Bearer ${token}`);
  }
  const request = new Request<unknown, IncomingRequestCfProperties>(
    `https://stratadb.test${path}`,
    { ...init, headers },
  );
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
        expect(error instanceof DomainError && error.code).toBe(
          "misconfigured",
        );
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

  /** The test env whose CONFIG reads no record and refuses every write. */
  function unwritable(jurisdiction: string): {
    env: Cloudflare.Env;
    asked: Asked;
    puts: () => number;
  } {
    let puts = 0;
    const { env: base, asked } = envIn(jurisdiction);
    return {
      asked,
      puts: () => puts,
      env: envWith(
        {
          CONFIG: {
            get: () => Promise.resolve(null),
            put: () => {
              puts++;
              return Promise.reject(new Error("KV PUT failed: 429"));
            },
          },
        },
        base,
      ),
    };
  }

  // On the upgrade of a busy deployment every isolate writes the first
  // record at once, and KV refuses most of the writes: that must not
  // refuse the requests (503 unavailable) where the record would only say
  // what the deployment already does.
  it("serves with none configured when the first record cannot be written", async () => {
    await env.SHARD_MAP.put(SHARD_MAP_KV_KEY, "{}");
    const { env: none, puts } = unwritable("");
    let now = 5_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      await requireResidency(none);
      expect(puts()).toBe(1);
      // Served again without a write until the recheck...
      now += RESIDENCY_RECHECK_MS - 1;
      await requireResidency(none);
      expect(puts()).toBe(1);
      // ...then written again.
      now += 1;
      await requireResidency(none);
      expect(puts()).toBe(2);
    } finally {
      vi.restoreAllMocks();
    }
    // Through the Worker too.
    clearResidencyCache();
    const served = await send(none, `/kv/${unique("unwritten")}`);
    expect(served.status).toBe(404);
  });

  // With a jurisdiction configured nothing may be created before the
  // record is: objects made in eu with no record would later be taken for
  // data with none.
  it("refuses with a jurisdiction configured when the first record cannot be written", async () => {
    const { env: eu, asked } = unwritable("eu");
    await expect(requireResidency(eu)).rejects.toMatchObject({
      code: "unavailable",
    });
    const refused = await send(eu, `/kv/${unique("unwritten")}`);
    expect(refused.status).toBe(503);
    expect(await errorOf(refused)).toBe("unavailable");
    expect(asked).toEqual({ SHARD: [], DIRECTORY: [], COORDINATOR: [] });
  });

  it("fails closed when the record cannot be read", async () => {
    const broken = envWith({
      CONFIG: {
        get: () => Promise.reject(new Error("KV is down")),
        put: () => Promise.reject(new Error("KV is down")),
      },
    });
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

describe("the OAuth endpoints, which keep records in Budget objects", () => {
  afterEach(async () => {
    await env.CONFIG.delete(CONFIG_KV_KEY);
    clearConfigCache();
  });

  it("are refused, and reach no object, outside the data's jurisdiction", async () => {
    await env.CONFIG.put(
      CONFIG_KV_KEY,
      JSON.stringify({ ...DEFAULT_CONFIG, oauthEnabled: true }),
    );
    clearConfigCache();
    const { env: bad } = envIn("mars");
    const budgets: string[] = [];
    const watched = {
      ...bad,
      BUDGET: new Proxy(env.BUDGET, {
        get(target, property) {
          budgets.push(String(property));
          const value: unknown = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    };
    // Anonymous, with a refresh token that names a client: it would be
    // looked up in that client's Budget object.
    const token = await send(
      watched,
      "/oauth/token",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `grant_type=refresh_token&refresh_token=sdbr_default_${"a".repeat(43)}`,
      },
      null,
    );
    expect(token.status).toBe(503);
    await token.body?.cancel();
    // An OAuth access token as a bearer token: looked up there too.
    const mcp = await send(
      watched,
      "/mcp",
      { method: "POST", body: "{}" },
      `sdbo_default_${"a".repeat(43)}`,
    );
    expect(mcp.status).toBe(503);
    expect(await errorOf(mcp)).toBe("misconfigured");
    expect(budgets).toEqual([]);
  });
});

/** A DurableObjectId double: its name and its place, told apart by key. */
function idDouble(
  key: string,
  name?: string,
  jurisdiction?: string,
): DurableObjectId {
  return {
    ...(name === undefined ? {} : { name }),
    ...(jurisdiction === undefined ? {} : { jurisdiction }),
    toString: () => key,
    equals: (other) => other.toString() === key,
  };
}

/**
 * A namespace double whose ids differ by jurisdiction, as Cloudflare's
 * do: the name `n` is the key `/n` with none, `j/n` in jurisdiction `j`.
 */
function placedIds(jurisdiction = ""): ObjectIds {
  return {
    idFromName: (name) => idDouble(`${jurisdiction}/${name}`),
    jurisdiction: (j) => placedIds(j),
  };
}

/** An object state double: its id, its alarms and a key-value storage. */
function stateDouble(id: DurableObjectId): {
  ctx: DurableObjectState;
  alarms: number[];
  stored: Map<string, unknown>;
} {
  const alarms: number[] = [];
  const stored = new Map<string, unknown>();
  const storage = {
    setAlarm: (at: number) => {
      alarms.push(at);
      return Promise.resolve();
    },
    get: (key: string) => Promise.resolve(stored.get(key)),
    put: (key: string, value: unknown) => {
      stored.set(key, value);
      return Promise.resolve();
    },
    delete: (key: string) => Promise.resolve(stored.delete(key)),
  };
  return {
    // semguard: -typescript/no-as-cast -- a double of the four DurableObjectStorage methods holdIfStranded calls, over a Map; the interface's overloaded get, put and delete (single keys and arrays) cannot be met by it
    ctx: { id, storage } as unknown as DurableObjectState,
    alarms,
    stored,
  };
}

describe("an object outside the configured jurisdiction", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is told apart by ctx.id.jurisdiction when it has one", async () => {
    const { env: eu } = envIn("eu");
    const { env: none } = envIn("");
    const inEu = stateDouble(idDouble("eu/x", "x", "eu"));
    expect(await holdIfStranded(inEu.ctx, eu, placedIds())).toBeNull();
    expect(await holdIfStranded(inEu.ctx, none, placedIds())).not.toBeNull();
    const inNone = stateDouble(idDouble("/x", "x"));
    expect(await holdIfStranded(inNone.ctx, none, placedIds())).toBeNull();
  });

  // ctx.id.jurisdiction may be absent inside an object even in a
  // jurisdiction (workerd shows none): the object then compares its id
  // with the one its name has in the configured jurisdiction, instead of
  // taking itself for an object with none and holding its alarm forever.
  it("is told apart by its id and name without ctx.id.jurisdiction", async () => {
    const { env: eu } = envIn("eu");
    const { env: none } = envIn("");
    const inEu = stateDouble(idDouble("eu/x", "x"));
    expect(await holdIfStranded(inEu.ctx, eu, placedIds())).toBeNull();
    expect(inEu.alarms).toEqual([]);
    expect(await holdIfStranded(inEu.ctx, none, placedIds())).not.toBeNull();
    const inNone = stateDouble(idDouble("/x", "x"));
    expect(await holdIfStranded(inNone.ctx, none, placedIds())).toBeNull();
    expect(await holdIfStranded(inNone.ctx, eu, placedIds())).not.toBeNull();
  });

  it("is not held when it can tell neither", async () => {
    const { env: eu } = envIn("eu");
    const unknown = stateDouble(idDouble("?"));
    expect(await holdIfStranded(unknown.ctx, eu, placedIds())).toBeNull();
    expect(unknown.alarms).toEqual([]);
  });

  // A mistaken deploy reverted soon must not stall every alarm for an
  // hour: the first holds, and those for an invalid setting, are short.
  it("holds briefly at first, for an hour once it stays outside", async () => {
    const { env: eu } = envIn("eu");
    const { env: none } = envIn("");
    const { ctx, alarms, stored } = stateDouble(idDouble("/x", "x"));
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    expect(await holdIfStranded(ctx, eu, placedIds())).toBe(
      now + STRANDED_SHORT_DELAY_MS,
    );
    expect(stored.get(STRANDED_SINCE_KEY)).toBe(now);
    now += STRANDED_GRACE_MS - 1;
    expect(await holdIfStranded(ctx, eu, placedIds())).toBe(
      now + STRANDED_SHORT_DELAY_MS,
    );
    now += 1;
    expect(await holdIfStranded(ctx, eu, placedIds())).toBe(
      now + STRANDED_ALARM_DELAY_MS,
    );
    expect(alarms).toHaveLength(3);
    // Set back: it acts, forgets the hold, and a later one starts short.
    expect(await holdIfStranded(ctx, none, placedIds())).toBeNull();
    expect(stored.has(STRANDED_SINCE_KEY)).toBe(false);
    now += STRANDED_ALARM_DELAY_MS;
    expect(await holdIfStranded(ctx, eu, placedIds())).toBe(
      now + STRANDED_SHORT_DELAY_MS,
    );
  });

  it("holds briefly while the setting is invalid", async () => {
    const { env: bad } = envIn("mars");
    const { ctx, stored } = stateDouble(idDouble("/x", "x"));
    const now = 2_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    expect(await holdIfStranded(ctx, bad, placedIds())).toBe(
      now + STRANDED_SHORT_DELAY_MS,
    );
    expect(stored.size).toBe(0);
  });

  /** env.SHARD and the others as namespaces whose ids differ by place. */
  function placedEnv(jurisdiction: string): Cloudflare.Env {
    const placed = <T extends Pick<DurableObjectNamespace, "idFromName">>(
      namespace: T,
    ): T =>
      new Proxy(namespace, {
        get(target, property) {
          if (property === "jurisdiction") {
            return (j: string) => ({
              idFromName: (name: string) => target.idFromName(`${j}/${name}`),
            });
          }
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    return envWith({
      JURISDICTION: jurisdiction,
      SHARD: placed(env.SHARD),
      DIRECTORY: placed(env.DIRECTORY),
      COORDINATOR: placed(env.COORDINATOR),
    });
  }

  it.each(["SHARD", "DIRECTORY", "COORDINATOR"] as const)(
    "%s holds its alarm",
    async (binding) => {
      const stub = env[binding].getByName(unique(`stranded-${binding}`));
      await runInDurableObject(
        stub,
        async (instance: Shard | Directory | Coordinator, state) => {
          // The object runs with an env that names a jurisdiction its id
          // (none, in workerd) is not in.
          Object.defineProperty(instance, "env", { value: placedEnv("eu") });
          const before = runtimeNow();
          await instance.alarm();
          expect(await state.storage.getAlarm()).toBeGreaterThanOrEqual(
            before + STRANDED_SHORT_DELAY_MS,
          );
          expect(await state.storage.get(STRANDED_SINCE_KEY)).toBeTypeOf(
            "number",
          );
        },
      );
    },
  );

  it.each(["SHARD", "DIRECTORY", "COORDINATOR"] as const)(
    "%s in the configured jurisdiction acts without ctx.id.jurisdiction",
    async (binding) => {
      const stub = env[binding].getByName(unique(`placed-${binding}`));
      await runInDurableObject(stub, async (_instance, state) => {
        expect(state.id.jurisdiction).toBeUndefined();
        // The namespace in "eu" gives this object's own id for its name:
        // the object is where the configuration says.
        const { env: eu } = envIn("eu");
        expect(await holdIfStranded(state, eu, eu[binding])).toBeNull();
        // In a namespace whose eu ids differ, it is outside.
        const placed = placedEnv("eu");
        expect(
          await holdIfStranded(state, placed, placed[binding]),
        ).not.toBeNull();
      });
    },
  );
});
