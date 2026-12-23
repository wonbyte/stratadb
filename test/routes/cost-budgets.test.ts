/**
 * What the main request paths cost, held to a budget each: Durable Object
 * RPCs by class and method, SQL statements per class of object (and how
 * many objects), Workers KV, R2 and Cache API calls, for one request and
 * the `waitUntil` work it leaves (test/support/cost.ts counts them).
 *
 * Each path is measured with the default configuration and, where a
 * feature changes its cost, with that feature on. The budgets are what
 * the paths cost when they were written down: a change that makes one
 * cost more fails here, naming each count that grew, and is either fixed
 * or raises the budget on purpose, in review (CONTRIBUTING.md, "Cost
 * budgets"). A path that costs less passes, and says so in the log, so
 * that its budget can be lowered.
 *
 * Every path is measured warm: the same request once before (caches of
 * the isolate filled, objects running, slots written), with the clock
 * held still (`vi.spyOn(Date, "now")`) so that no cache's time runs out
 * between the two.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, type RuntimeConfig } from "../../src/core/config";
import { coordinatorStub } from "../../src/cluster/residency";
import { COORDINATOR_POOL_SIZE } from "../../src/coordinator/coordinator";
import { pkceChallenge } from "../../src/worker/oauth";
import { SMALL_VALUE_CHARS } from "../../src/kv/read-cache";
import { allShardNames, shardStub } from "../support/cluster";
import { runtimeNow } from "../support/clock";
import {
  installCostCounters,
  measure,
  overBudget,
  type Cost,
} from "../support/cost";
import {
  call,
  callAnonymous,
  callJson,
  uniqueOnShard,
} from "../support/helpers";

const ORIGIN = "https://stratadb.test";

/**
 * The budgets. Keys are `<method> <path> (<what is on>)`; counts are
 * `rpc <Class>.<method>`, `sql <Class>` (statements), `objects <Class>`
 * (objects whose SQL ran), `kv <op>`, `r2 <op>`, `cache <op>`. A count
 * not listed is 0.
 */
const BUDGETS: Readonly<Record<string, Cost>> = {
  // A small value: the pointer only, the shard sends the value with its
  // version check (read-cache.ts SMALL_VALUE_CHARS).
  "GET /kv (default)": {
    "cache match": 1,
    "objects Shard": 1,
    "rpc Shard.readLatest": 1,
    "sql Shard": 4,
  },
  // A larger value: the pointer and the value, which the shard confirms.
  "GET /kv (larger value)": {
    "cache match": 2,
    "objects Shard": 1,
    "rpc Shard.readLatest": 1,
    "sql Shard": 4,
  },
  "GET /kv (max-stale, cached)": {
    "cache match": 2,
  },
  "PUT /kv (default)": {
    "objects Shard": 1,
    "rpc Shard.putValue": 1,
    "sql Shard": 17,
  },
  "PUT /kv (update)": {
    "objects Shard": 1,
    "rpc Shard.putValue": 1,
    "sql Shard": 17,
  },
  "DELETE /kv (default)": {
    "objects Shard": 1,
    "rpc Shard.deleteValue": 1,
    "sql Shard": 15,
  },
  // On a branch (routes/branches.ts): one RPC, the branch's rows and
  // the base's merged on the shard; never the read cache.
  "PUT /kv (branch)": {
    "objects Shard": 1,
    "rpc Shard.branchWrite": 1,
    "sql Shard": 11,
  },
  "GET /kv (branch)": {
    "objects Shard": 1,
    "rpc Shard.branchRead": 1,
    "sql Shard": 7,
  },
  "GET /kv?prefix= (branch)": {
    "objects Shard": 1,
    "rpc Shard.branchScan": 1,
    "sql Shard": 7,
  },
  "GET /kv?prefix= (default)": {
    "objects Shard": 1,
    "rpc Shard.scanKeys": 1,
    "sql Shard": 4,
  },
  "GET /kv?prefix=&values=true": {
    "objects Shard": 1,
    "rpc Shard.scanKeys": 1,
    "sql Shard": 4,
  },
  "POST /batch/get (10 keys, every shard)": {
    "objects Shard": 4,
    "rpc Shard.readSlots": 4,
    "sql Shard": 40,
  },
  "POST /transactions/commit (one slot)": {
    "objects Shard": 1,
    "rpc Shard.commitKeys": 1,
    "sql Shard": 21,
  },
  "POST /transactions/commit (two shards)": {
    "objects Coordinator": 1,
    "objects Shard": 2,
    "rpc Coordinator.runKv": 1,
    "rpc Shard.commitKvPart": 2,
    "rpc Shard.prepareKvPart": 2,
    // On a running coordinator: every pool object started before (its
    // migrations run once, on construction).
    "sql Coordinator": 20,
    "sql Shard": 82,
  },
  "POST /ledger/transfers (two shards)": {
    "objects Coordinator": 1,
    "objects Shard": 2,
    "rpc Coordinator.run": 1,
    "rpc Shard.commitTransfer": 2,
    "rpc Shard.prepareTransfer": 2,
    // On a running coordinator, as a commit across shards.
    "sql Coordinator": 21,
    "sql Shard": 56,
  },
  "POST /ledger/transfers (one shard)": {
    "objects Shard": 1,
    "rpc Shard.transfer": 1,
    "sql Shard": 17,
  },
  "GET /ledger/accounts/<id>": {
    "objects Shard": 1,
    "rpc Shard.getAccount": 1,
    "sql Shard": 2,
  },
  // One statement more each (review): a lease or queue write looks for a
  // transaction prepared in its slot under the same idempotency key,
  // whose record it would otherwise take (kv/keyed.ts findKeyed).
  "POST /leases/<name>/acquire": {
    "objects Shard": 1,
    "rpc Shard.acquireLease": 1,
    "sql Shard": 17,
  },
  "POST /queues/<name>/items": {
    "objects Shard": 1,
    "rpc Shard.enqueueItem": 1,
    "sql Shard": 16,
  },
  "POST /queues/<name>/claim": {
    "objects Shard": 1,
    "rpc Shard.claimItems": 1,
    "sql Shard": 17,
  },
  "POST /search (no prefix indexed)": {
    "objects Shard": 4,
    "rpc Shard.searchText": 4,
    "sql Shard": 32,
  },
  // Refused from the published prefixes and the isolate's last refusal
  // (src/worker/search-coverage.ts): no shard is asked.
  "POST /search (another prefix indexed)": {},
  "PUT /kv (search on for the prefix)": {
    "objects Shard": 1,
    "rpc Shard.putValue": 1,
    "sql Shard": 17,
  },
  "POST /search (search on)": {
    "objects Shard": 4,
    "rpc Shard.searchText": 4,
    // One hit; 32 with none.
    "sql Shard": 35,
  },
  "GET /whoami (API_TOKEN)": {},
  "GET /whoami (client)": {
    "objects Budget": 1,
    "rpc Budget.gateSuspension": 1,
    "sql Budget": 1,
  },
  "POST /mcp kv_get (API_TOKEN)": {
    "cache match": 1,
    "objects Shard": 1,
    "rpc Shard.readLatest": 1,
    "sql Shard": 4,
  },
  "POST /mcp kv_put (API_TOKEN)": {
    "objects Shard": 1,
    "rpc Shard.putValue": 1,
    "sql Shard": 17,
  },
  "POST /mcp kv_put (OAuth caller)": {
    "objects Shard": 1,
    "rpc Shard.putValue": 1,
    "sql Shard": 17,
  },
  "PUT /kv by API_TOKEN": {
    "objects Shard": 1,
    "rpc Shard.putValue": 1,
    "sql Shard": 17,
  },
  "PUT /kv by a client without a budget": {
    "objects Budget": 1,
    "objects Shard": 1,
    "rpc Budget.gateRecord": 1,
    "rpc Shard.putValue": 1,
    "sql Budget": 3,
    "sql Shard": 17,
  },
  "PUT /kv by a client with a write budget": {
    "objects Budget": 1,
    "objects Shard": 1,
    "rpc Budget.gateAdmit": 1,
    "rpc Budget.gateFinish": 1,
    "rpc Shard.putValue": 1,
    "sql Budget": 12,
    "sql Shard": 17,
  },
  "PUT /kv by a client on the exact path": {
    "objects Budget": 1,
    "objects Shard": 1,
    "rpc Budget.gateAdmit": 1,
    "rpc Budget.gateFinish": 1,
    "rpc Shard.putValue": 1,
    "sql Budget": 8,
    "sql Shard": 17,
  },
  "PUT /kv by a minted token": {
    "objects Budget": 1,
    "objects Shard": 1,
    "rpc Budget.gateAdmit": 1,
    "rpc Budget.gateFinish": 1,
    "rpc Shard.putValue": 1,
    "sql Budget": 12,
    "sql Shard": 17,
  },
  "PUT /kv (a key schema on the prefix)": {
    "objects Shard": 1,
    "rpc Shard.putValue": 1,
    "sql Shard": 17,
  },
};

interface Caller {
  readonly name: string;
  readonly token: string;
}

let free: Caller;
let budgeted: Caller;
let exact: Caller;
let minted: string;
let oauthToken: string;
const accounts = { bank: "", from: "", to: "", near: "" };

function request(
  method: string,
  path: string,
  token: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Request {
  const text =
    body === undefined
      ? undefined
      : typeof body === "string"
        ? body
        : JSON.stringify(body);
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(typeof body === "object"
        ? { "content-type": "application/json" }
        : {}),
      ...headers,
    },
    ...(text === undefined ? {} : { body: text }),
  });
}

async function setConfig(config: Partial<RuntimeConfig>): Promise<void> {
  const response = await callJson("PUT", "/admin/config", {
    ...DEFAULT_CONFIG,
    ...config,
  });
  expect(response.status).toBe(200);
  await response.body?.cancel();
}

async function createClient(name: string, policy?: unknown): Promise<Caller> {
  const response = await callJson("POST", "/admin/clients", { name, policy });
  expect(response.status, await response.clone().text()).toBe(201);
  return { name, token: (await response.json<{ token: string }>()).token };
}

/** An OAuth access token for a client of the API token's reach. */
async function oauthAccessToken(): Promise<string> {
  const redirect = "https://app.example/callback";
  const registered = await callAnonymous("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Cost agent",
      redirect_uris: [redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(registered.status).toBe(201);
  const clientId = (await registered.json<{ client_id: string }>()).client_id;
  const verifier = `${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirect,
    code_challenge: await pkceChallenge(verifier),
    code_challenge_method: "S256",
    state: "s",
    resource: `${ORIGIN}/mcp`,
  });
  const page = await callAnonymous(`/oauth/authorize?${query.toString()}`);
  const html = await page.text();
  const nonce = /name="nonce" value="([^"]+)"/.exec(html)?.[1] ?? "";
  const cookie =
    /__Host-stratadb-oauth=([A-Za-z0-9_-]+)/.exec(
      page.headers.get("set-cookie") ?? "",
    )?.[1] ?? "";
  const consent = await callAnonymous("/oauth/authorize", {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `__Host-stratadb-oauth=${cookie}`,
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
    },
    body: new URLSearchParams({
      nonce,
      decision: "allow",
      token: env.API_TOKEN,
    }).toString(),
  });
  expect(consent.status).toBe(303);
  const code =
    new URL(consent.headers.get("location") ?? "").searchParams.get("code") ??
    "";
  const exchanged = await callAnonymous("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: redirect,
      code_verifier: verifier,
      resource: `${ORIGIN}/mcp`,
    }).toString(),
  });
  expect(exchanged.status, await exchanged.clone().text()).toBe(200);
  return (await exchanged.json<{ access_token: string }>()).access_token;
}

async function fund(): Promise<void> {
  accounts.bank = uniqueOnShard("cost-bank", "shard-2");
  accounts.from = uniqueOnShard("cost-from", "shard-0");
  accounts.to = uniqueOnShard("cost-to", "shard-1");
  accounts.near = uniqueOnShard("cost-near", "shard-0");
  const created = await callJson("PUT", `/ledger/accounts/${accounts.bank}`, {
    kind: "system",
  });
  await created.body?.cancel();
  for (const user of [accounts.from, accounts.to, accounts.near]) {
    await (
      await callJson("PUT", `/ledger/accounts/${user}`, {})
    ).body?.cancel();
  }
  const funded = await callJson(
    "POST",
    "/ledger/transfers",
    { fromAccount: accounts.bank, toAccount: accounts.from, amount: 1_000 },
    { "idempotency-key": "cost-fund" },
  );
  expect(funded.status).toBe(201);
  await funded.body?.cancel();
}

beforeAll(async () => {
  await runInDurableObject(shardStub("shard-0"), (_instance, state) => {
    installCostCounters(state.storage.sql);
  });
  await setConfig({ oauthEnabled: true });
  free = await createClient("cost-free");
  budgeted = await createClient("cost-budgeted", {
    budget: { writesPerHour: 1_000_000 },
    delegation: true,
  });
  exact = await createClient("cost-exact", { exactSuspension: true });
  const minting = await callAnonymous("/tokens", {
    method: "POST",
    headers: {
      authorization: `Bearer ${budgeted.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ label: "cost", ttlSeconds: 3_600 }),
  });
  expect(minting.status, await minting.clone().text()).toBe(201);
  minted = (await minting.json<{ token: string }>()).token;
  oauthToken = await oauthAccessToken();
  await fund();
  // Every shard has run, so no path pays for an object's first start.
  for (const name of allShardNames()) {
    await shardStub(name).auditLedger();
  }
  // And every pool coordinator: a measured transfer or commit hashes to
  // one the warm-up did not, which would count its migrations.
  await Promise.all(
    Array.from({ length: COORDINATOR_POOL_SIZE }, (_, pool) =>
      coordinatorStub(env, `pool#${pool}`).status("cost-warm-up"),
    ),
  );
});

afterAll(() => {
  vi.restoreAllMocks();
});

const measured: [string, Cost][] = [];

afterAll(() => {
  // The table, for a deliberate budget change (CONTRIBUTING.md).
  console.log(JSON.stringify(Object.fromEntries(measured), null, 2));
});

let serial = 0;

/** A key of the one slot every key-value path here writes. */
function key(name: string): string {
  serial += 1;
  return `{cost}:${name}-${serial}`;
}

function expectStatus(...statuses: number[]) {
  return async (response: Response): Promise<void> => {
    const text = await response.text();
    expect(statuses, text).toContain(response.status);
  };
}

/**
 * Measures one path: a first request warms it, a second is counted.
 * `make` is called again for each, and again for a retake (support/cost.ts),
 * so a request it builds with new keys needs a new idempotency key too, and
 * the keys one slot (`{cost}`): a shard's first write costs more. The
 * clock stands still from the warm-up to the end of the measurement.
 */
async function costOf(
  path: string,
  make: () => Request,
  check: (response: Response) => Promise<void> = expectStatus(200, 201, 204),
): Promise<void> {
  const frozen = vi.spyOn(Date, "now").mockReturnValue(runtimeNow());
  try {
    await measure(make, check);
    const cost = await measure(make, check);
    measured.push([path, cost]);
    const budget = BUDGETS[path];
    expect
      .soft(budget, `no budget for ${path}: ${JSON.stringify(cost)}`)
      .toBeDefined();
    const { grew, shrank } = overBudget(cost, budget ?? {});
    if (shrank.length > 0) {
      console.log(`${path} costs less than its budget: ${shrank.join("; ")}`);
    }
    expect.soft(grew, `${path} costs more than its budget`).toEqual([]);
  } finally {
    frozen.mockRestore();
  }
}

describe("key-value", () => {
  it("GET /kv", async () => {
    const k = key("get");
    await (
      await call(`/kv/${encodeURIComponent(k)}`, { method: "PUT", body: "v" })
    ).body?.cancel();
    await costOf("GET /kv (default)", () =>
      request("GET", `/kv/${encodeURIComponent(k)}`, env.API_TOKEN),
    );
    const larger = key("get-larger");
    await (
      await call(`/kv/${encodeURIComponent(larger)}`, {
        method: "PUT",
        body: "v".repeat(SMALL_VALUE_CHARS + 1),
      })
    ).body?.cancel();
    await costOf("GET /kv (larger value)", () =>
      request("GET", `/kv/${encodeURIComponent(larger)}`, env.API_TOKEN),
    );
    await costOf("GET /kv (max-stale, cached)", () =>
      request("GET", `/kv/${encodeURIComponent(k)}`, env.API_TOKEN, undefined, {
        "cache-control": "max-stale=30",
      }),
    );
  });

  it("PUT and DELETE /kv", async () => {
    await costOf("PUT /kv (default)", () =>
      request(
        "PUT",
        `/kv/${encodeURIComponent(key("put"))}`,
        env.API_TOKEN,
        "v",
      ),
    );
    await costOf("PUT /kv (update)", () => {
      return request(
        "PUT",
        `/kv/${encodeURIComponent("{cost}:same")}`,
        env.API_TOKEN,
        "v",
      );
    });
    await costOf("DELETE /kv (default)", () =>
      request(
        "DELETE",
        `/kv/${encodeURIComponent("{cost}:same")}`,
        env.API_TOKEN,
      ),
    );
  });

  // A branch (routes/branches.ts) costs its own requests one Shard RPC
  // each, as the base does, and the base's paths nothing (above).
  it("on a branch: PUT, GET and GET /kv?prefix=", async () => {
    const made = await callJson("POST", "/branches", { prefix: "{cost}:br-" });
    expect(made.status, await made.clone().text()).toBe(201);
    const { id } = await made.json<{ id: string }>();
    const on = `/branches/${id}`;
    await costOf(
      "PUT /kv (branch)",
      () =>
        request(
          "PUT",
          `${on}/kv/${encodeURIComponent("{cost}:br-k")}`,
          env.API_TOKEN,
          "v",
        ),
      expectStatus(200, 201),
    );
    await costOf("GET /kv (branch)", () =>
      request(
        "GET",
        `${on}/kv/${encodeURIComponent("{cost}:br-k")}`,
        env.API_TOKEN,
      ),
    );
    await costOf("GET /kv?prefix= (branch)", () =>
      request(
        "GET",
        `${on}/kv?prefix=${encodeURIComponent("{cost}:br-")}`,
        env.API_TOKEN,
      ),
    );
  });

  it("GET /kv?prefix= and POST /batch/get", async () => {
    for (let i = 0; i < 10; i++) {
      await (
        await call(`/kv/${encodeURIComponent(`{cost}:list-${i}`)}`, {
          method: "PUT",
          body: "v",
        })
      ).body?.cancel();
    }
    await costOf("GET /kv?prefix= (default)", () =>
      request(
        "GET",
        `/kv?prefix=${encodeURIComponent("{cost}:list-")}`,
        env.API_TOKEN,
      ),
    );
    await costOf("GET /kv?prefix=&values=true", () =>
      request(
        "GET",
        `/kv?prefix=${encodeURIComponent("{cost}:list-")}&values=true`,
        env.API_TOKEN,
      ),
    );
    // Ten keys over many slots and every shard.
    const keys = Array.from({ length: 10 }, (_, i) => `cost-batch-${i}`);
    await costOf("POST /batch/get (10 keys, every shard)", () =>
      request("POST", "/batch/get", env.API_TOKEN, { keys }),
    );
  });

  it("POST /transactions/commit", async () => {
    await costOf("POST /transactions/commit (one slot)", () =>
      request(
        "POST",
        "/transactions/commit",
        env.API_TOKEN,
        {
          reads: [],
          writes: [
            { key: key("txn-a"), value: "a" },
            { key: key("txn-b"), value: "b" },
          ],
        },
        { "idempotency-key": `cost-txn-one-${serial++}` },
      ),
    );
    await costOf("POST /transactions/commit (two shards)", () =>
      request(
        "POST",
        "/transactions/commit",
        env.API_TOKEN,
        {
          reads: [],
          writes: [
            { key: uniqueOnShard("cost-txn-x", "shard-0"), value: "x" },
            { key: uniqueOnShard("cost-txn-y", "shard-1"), value: "y" },
          ],
        },
        { "idempotency-key": `cost-txn-two-${serial++}` },
      ),
    );
  });
});

describe("ledger", () => {
  it("POST /ledger/transfers", async () => {
    let n = 0;
    await costOf("POST /ledger/transfers (two shards)", () => {
      n += 1;
      return request(
        "POST",
        "/ledger/transfers",
        env.API_TOKEN,
        { fromAccount: accounts.from, toAccount: accounts.to, amount: 1 },
        { "idempotency-key": `cost-transfer-${n}` },
      );
    });
    await costOf("POST /ledger/transfers (one shard)", () => {
      n += 1;
      return request(
        "POST",
        "/ledger/transfers",
        env.API_TOKEN,
        { fromAccount: accounts.from, toAccount: accounts.near, amount: 1 },
        { "idempotency-key": `cost-transfer-${n}` },
      );
    });
    await costOf("GET /ledger/accounts/<id>", () =>
      request("GET", `/ledger/accounts/${accounts.from}`, env.API_TOKEN),
    );
  });
});

describe("leases and queues", () => {
  it("acquires a lease, enqueues and claims", async () => {
    await costOf("POST /leases/<name>/acquire", () =>
      request("POST", `/leases/${key("lease")}/acquire`, env.API_TOKEN, {
        holder: "cost",
        ttlMs: 60_000,
      }),
    );
    const queue = "cost-queue";
    await costOf("POST /queues/<name>/items", () =>
      request("POST", `/queues/${queue}/items`, env.API_TOKEN, { value: "v" }),
    );
    await costOf("POST /queues/<name>/claim", () =>
      request("POST", `/queues/${queue}/claim`, env.API_TOKEN, { max: 1 }),
    );
  });
});

describe("search, whoami, MCP", () => {
  it("POST /search", async () => {
    await costOf(
      "POST /search (no prefix indexed)",
      () =>
        request("POST", "/search", env.API_TOKEN, {
          query: "anything",
          prefix: "cost-none/",
        }),
      expectStatus(409),
    );
    const enabled = await callJson("PUT", "/admin/search/cost-doc", {});
    expect(enabled.status, await enabled.clone().text()).toBe(200);
    await enabled.body?.cancel();
    await (
      await call("/kv/cost-doc/a", { method: "PUT", body: "alpha words" })
    ).body?.cancel();
    await costOf(
      "POST /search (another prefix indexed)",
      () =>
        request("POST", "/search", env.API_TOKEN, {
          query: "anything",
          prefix: "cost-none/",
        }),
      expectStatus(409),
    );
    await costOf("PUT /kv (search on for the prefix)", () =>
      request(
        "PUT",
        `/kv/cost-doc/{cost}-${serial++}`,
        env.API_TOKEN,
        "beta words",
      ),
    );
    // A search costs three statements a hit, so it has to find the same
    // each time: "alpha" is in one document, indexed here (the alarm would
    // in its own time), and not in what the PUT above wrote.
    for (const name of allShardNames()) {
      await runDurableObjectAlarm(shardStub(name));
    }
    await costOf(
      "POST /search (search on)",
      () =>
        request("POST", "/search", env.API_TOKEN, {
          query: "alpha",
          prefix: "cost-doc/",
        }),
      async (response) => {
        const found = await response.json<{ results: { key: string }[] }>();
        expect(found.results.map((hit) => hit.key)).toEqual(["cost-doc/a"]);
      },
    );
  });

  it("GET /whoami", async () => {
    await costOf("GET /whoami (API_TOKEN)", () =>
      request("GET", "/whoami", env.API_TOKEN),
    );
    await costOf("GET /whoami (client)", () =>
      request("GET", "/whoami", free.token),
    );
  });

  it("POST /mcp tools/call", async () => {
    const k = key("mcp");
    await (
      await call(`/kv/${encodeURIComponent(k)}`, { method: "PUT", body: "v" })
    ).body?.cancel();
    const rpc = (token: string, name: string, args: unknown) => () =>
      request("POST", "/mcp", token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });
    await costOf(
      "POST /mcp kv_get (API_TOKEN)",
      rpc(env.API_TOKEN, "kv_get", { key: k }),
    );
    await costOf(
      "POST /mcp kv_put (API_TOKEN)",
      rpc(env.API_TOKEN, "kv_put", { key: k, value: "w" }),
    );
    await costOf(
      "POST /mcp kv_put (OAuth caller)",
      rpc(oauthToken, "kv_put", { key: k, value: "o" }),
    );
  });
});

describe("writes by kind of caller", () => {
  const put = (token: string) => () =>
    request("PUT", `/kv/${encodeURIComponent(key("caller"))}`, token, "v");

  it("PUT /kv by each kind of credential", async () => {
    await costOf("PUT /kv by API_TOKEN", put(env.API_TOKEN));
    await costOf("PUT /kv by a client without a budget", put(free.token));
    await costOf(
      "PUT /kv by a client with a write budget",
      put(budgeted.token),
    );
    await costOf("PUT /kv by a client on the exact path", put(exact.token));
    await costOf("PUT /kv by a minted token", put(minted));
  });

  it("PUT /kv under a key schema", async () => {
    const stored = await callJson("PUT", "/admin/schemas/cost-schema", {
      type: "object",
    });
    expect(stored.status, await stored.clone().text()).toBe(200);
    await stored.body?.cancel();
    await costOf("PUT /kv (a key schema on the prefix)", () =>
      request("PUT", `/kv/cost-schema/{cost}-${serial++}`, env.API_TOKEN, "{}"),
    );
  });
});

describe("the budget check", () => {
  it("names each count that grew, and each that shrank", () => {
    expect(
      overBudget(
        { "rpc Shard.putValue": 2, "sql Shard": 19, "kv get": 1 },
        { "rpc Shard.putValue": 1, "sql Shard": 20 },
      ),
    ).toEqual({
      grew: ["kv get: 1, not in the budget", "rpc Shard.putValue: 2, budget 1"],
      shrank: ["sql Shard: 19, budget 20"],
    });
  });
});
