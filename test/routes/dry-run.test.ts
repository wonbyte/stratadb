/**
 * Dry runs over HTTP (`X-Stratadb-Dry-Run: true`, src/worker/dry-run.ts):
 * for a table of writes, a dry run answers what the same request then
 * does for real (the same refusal, or the outcome it then has), and
 * changes nothing in between; read-only clients and read-only mode may
 * dry-run; a dry run of a route without one is refused, never carried
 * out (THREAT-MODEL.md, I27).
 */
import { describe, afterEach, expect, it } from "vitest";
import { DEFAULT_CONFIG, type RuntimeConfig } from "../../src/core/config";
import { clearThrottled } from "../../src/worker/rate-limit";
import {
  call,
  callAnonymous,
  callJson,
  unique,
  uniqueOnShard,
  type ErrorBody,
} from "../support/helpers";

const DRY = { "x-stratadb-dry-run": "true" };

async function setConfig(config: Partial<RuntimeConfig>): Promise<void> {
  const response = await callJson("PUT", "/admin/config", {
    ...DEFAULT_CONFIG,
    ...config,
  });
  expect(response.status).toBe(200);
  await response.body?.cancel();
}

afterEach(async () => {
  await setConfig({});
  clearThrottled();
});

/** A request of the table: sent once as a dry run, then for real. */
interface Sent {
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly text?: string;
  readonly json?: unknown;
}

function send(
  request: Sent,
  extra: Record<string, string> = {},
): Promise<Response> {
  const headers = { ...request.headers, ...extra };
  return request.json === undefined
    ? call(request.path, {
        method: request.method,
        headers,
        ...(request.text === undefined ? {} : { body: request.text }),
      })
    : callJson(request.method, request.path, request.json, headers);
}

/**
 * What an answer says happened, in the dry run's words: a refusal's
 * status and code, or the outcome.
 */
async function outcomeOf(
  response: Response,
): Promise<{ status?: number; error?: string; outcome?: string }> {
  if (response.status >= 400) {
    const body = await response.json<ErrorBody>();
    return { status: response.status, error: body.error };
  }
  const replayed = response.headers.get("idempotent-replayed") === "true";
  if (response.status === 204) {
    return { outcome: "deleted" };
  }
  const body = await response.json<Record<string, unknown>>();
  if (body["dryRun"] === true) {
    return { outcome: String(body["outcome"]) };
  }
  if (replayed) {
    return { outcome: "would_replay" };
  }
  if (typeof body["outcome"] === "string") {
    return { outcome: body["outcome"] };
  }
  if (body["transferId"] !== undefined || body["versions"] !== undefined) {
    return { outcome: "committed" };
  }
  return { outcome: response.status === 201 ? "created" : "existed" };
}

/** A key's state, as a version (or absence) the dry run must not move. */
async function stateOf(path: string): Promise<string> {
  // A key is read from its shard (a batch read is never cached), so that
  // a write the cache has not seen yet would show.
  const response = path.startsWith("/kv/")
    ? await callJson("POST", "/batch/get", {
        keys: [decodeURIComponent(path.slice("/kv/".length))],
      })
    : await call(path);
  // An error names its request: not part of the state.
  const text = (await response.text()).replace(/"requestId":"[^"]*"/, "");
  return `${response.status} ${text}`;
}

async function putKey(key: string, value = "v"): Promise<number> {
  const response = await call(`/kv/${encodeURIComponent(key)}`, {
    method: "PUT",
    body: value,
  });
  expect(response.status).toBeLessThan(300);
  return (await response.json<{ version: number }>()).version;
}

async function account(id: string, funded = 0): Promise<void> {
  await (await callJson("PUT", `/ledger/accounts/${id}`, {})).body?.cancel();
  if (funded > 0) {
    const mint = unique("mint");
    await (
      await callJson("PUT", `/ledger/accounts/${mint}`, { kind: "system" })
    ).body?.cancel();
    const funding = await callJson(
      "POST",
      "/ledger/transfers",
      { fromAccount: mint, toAccount: id, amount: funded },
      { "idempotency-key": unique("fund") },
    );
    expect(funding.status).toBe(201);
    await funding.body?.cancel();
  }
}

interface Case {
  readonly name: string;
  /** Prepares the state; returns the request and the paths it may change. */
  readonly setup: () => Promise<{ request: Sent; watch: string[] }>;
  /** What the dry run, and then the write, answer. */
  readonly expected: { status?: number; error?: string; outcome?: string };
}

const kvPath = (key: string): string => `/kv/${encodeURIComponent(key)}`;

const CASES: readonly Case[] = [
  {
    name: "a put of a new key",
    setup: async () => {
      const key = unique("{dr}new");
      return {
        request: { method: "PUT", path: kvPath(key), text: "x" },
        watch: [kvPath(key)],
      };
    },
    expected: { outcome: "created" },
  },
  {
    name: "a put over a key",
    setup: async () => {
      const key = unique("{dr}upd");
      await putKey(key);
      return {
        request: { method: "PUT", path: kvPath(key), text: "y" },
        watch: [kvPath(key)],
      };
    },
    expected: { outcome: "updated" },
  },
  {
    name: "a put whose If-Match is outdated",
    setup: async () => {
      const key = unique("{dr}cond");
      const version = await putKey(key);
      await putKey(key, "again");
      return {
        request: {
          method: "PUT",
          path: kvPath(key),
          text: "y",
          headers: { "if-match": `"${version}"` },
        },
        watch: [kvPath(key)],
      };
    },
    expected: { status: 412, error: "precondition_failed" },
  },
  {
    name: "a create-only put of a key that exists",
    setup: async () => {
      const key = unique("{dr}abs");
      await putKey(key);
      return {
        request: {
          method: "PUT",
          path: kvPath(key),
          text: "y",
          headers: { "if-none-match": "*" },
        },
        watch: [kvPath(key)],
      };
    },
    expected: { status: 412, error: "precondition_failed" },
  },
  {
    name: "a put retried with its idempotency key",
    setup: async () => {
      const key = unique("{dr}rep");
      const idempotencyKey = unique("ik");
      const request = {
        method: "PUT",
        path: kvPath(key),
        text: "v",
        headers: { "idempotency-key": idempotencyKey },
      };
      await (await send(request)).body?.cancel();
      return { request, watch: [kvPath(key)] };
    },
    expected: { outcome: "would_replay" },
  },
  {
    name: "a put that reuses an idempotency key for another value",
    setup: async () => {
      const key = unique("{dr}ikc");
      const idempotencyKey = unique("ik");
      await (
        await send({
          method: "PUT",
          path: kvPath(key),
          text: "v",
          headers: { "idempotency-key": idempotencyKey },
        })
      ).body?.cancel();
      return {
        request: {
          method: "PUT",
          path: kvPath(key),
          text: "other",
          headers: { "idempotency-key": idempotencyKey },
        },
        watch: [kvPath(key)],
      };
    },
    expected: { status: 409, error: "idempotency_conflict" },
  },
  {
    name: "a delete of a key",
    setup: async () => {
      const key = unique("{dr}del");
      await putKey(key);
      return {
        request: { method: "DELETE", path: kvPath(key) },
        watch: [kvPath(key)],
      };
    },
    expected: { outcome: "deleted" },
  },
  {
    name: "a delete whose If-Match is outdated",
    setup: async () => {
      const key = unique("{dr}delc");
      const version = await putKey(key);
      await putKey(key, "again");
      return {
        request: {
          method: "DELETE",
          path: kvPath(key),
          headers: { "if-match": `"${version}"` },
        },
        watch: [kvPath(key)],
      };
    },
    expected: { status: 412, error: "precondition_failed" },
  },
  {
    name: "a commit in one slot",
    setup: async () => {
      const tag = unique("dr1");
      const a = `{${tag}}a`;
      const version = await putKey(a);
      return {
        request: {
          method: "POST",
          path: "/transactions/commit",
          headers: { "idempotency-key": unique("c") },
          json: {
            reads: [{ key: a, version }],
            writes: [
              { key: a, value: "2" },
              { key: `{${tag}}b`, value: "3" },
            ],
          },
        },
        watch: [kvPath(a), kvPath(`{${tag}}b`)],
      };
    },
    expected: { outcome: "committed" },
  },
  {
    name: "a commit in one slot whose read is outdated",
    setup: async () => {
      const a = unique("{dr2}a");
      const version = await putKey(a);
      await putKey(a, "again");
      return {
        request: {
          method: "POST",
          path: "/transactions/commit",
          headers: { "idempotency-key": unique("c") },
          json: {
            reads: [{ key: a, version }],
            writes: [{ key: a, value: "2" }],
          },
        },
        watch: [kvPath(a)],
      };
    },
    expected: { status: 409, error: "transaction_conflict" },
  },
  {
    name: "a commit across slots",
    setup: async () => {
      const a = unique("{dr3a}k");
      const b = unique("{dr3b}k");
      const version = await putKey(a);
      return {
        request: {
          method: "POST",
          path: "/transactions/commit",
          headers: { "idempotency-key": unique("c") },
          json: {
            reads: [
              { key: a, version },
              { key: b, version: null },
            ],
            writes: [
              { key: a, value: "2" },
              { key: b, value: "3" },
            ],
          },
        },
        watch: [kvPath(a), kvPath(b)],
      };
    },
    expected: { outcome: "committed" },
  },
  {
    name: "a commit across slots whose read is outdated",
    setup: async () => {
      const a = unique("{dr4a}k");
      const b = unique("{dr4b}k");
      const version = await putKey(a);
      await putKey(b);
      return {
        request: {
          method: "POST",
          path: "/transactions/commit",
          headers: { "idempotency-key": unique("c") },
          json: {
            reads: [
              { key: a, version },
              { key: b, version: null },
            ],
            writes: [
              { key: a, value: "2" },
              { key: b, value: "3" },
            ],
          },
        },
        watch: [kvPath(a), kvPath(b)],
      };
    },
    expected: { status: 409, error: "transaction_conflict" },
  },
  {
    name: "a new account",
    setup: async () => {
      const id = unique("dra");
      return {
        request: { method: "PUT", path: `/ledger/accounts/${id}`, json: {} },
        watch: [`/ledger/accounts/${id}`],
      };
    },
    expected: { outcome: "created" },
  },
  {
    name: "an account that exists",
    setup: async () => {
      const id = unique("dre");
      await account(id);
      return {
        request: { method: "PUT", path: `/ledger/accounts/${id}`, json: {} },
        watch: [`/ledger/accounts/${id}`],
      };
    },
    expected: { outcome: "existed" },
  },
  ...(["shard-0", "shard-1"] as const).flatMap((second) => {
    const where = second === "shard-0" ? "on one shard" : "across shards";
    const pair = async (funded: number) => {
      const from = uniqueOnShard("drf", "shard-0");
      const to = uniqueOnShard("drt", second);
      await account(from, funded);
      await account(to);
      return { from, to };
    };
    const transfer = (
      from: string,
      to: string,
      amount: number,
      id: string,
    ) => ({
      method: "POST",
      path: "/ledger/transfers",
      json: { fromAccount: from, toAccount: to, amount },
      headers: { "idempotency-key": id },
    });
    const watch = (from: string, to: string) => [
      `/ledger/accounts/${from}`,
      `/ledger/accounts/${to}`,
      `/ledger/accounts/${from}/entries`,
      `/ledger/accounts/${to}/entries`,
    ];
    return [
      {
        name: `a transfer ${where}`,
        setup: async () => {
          const { from, to } = await pair(100);
          return {
            request: transfer(from, to, 60, unique("t")),
            watch: watch(from, to),
          };
        },
        expected: { outcome: "committed" },
      },
      {
        name: `a transfer ${where} without the funds`,
        setup: async () => {
          const { from, to } = await pair(100);
          return {
            request: transfer(from, to, 101, unique("t")),
            watch: watch(from, to),
          };
        },
        expected: { status: 422, error: "insufficient_funds" },
      },
      {
        name: `a transfer ${where} to an account that does not exist`,
        setup: async () => {
          const { from } = await pair(100);
          const to = uniqueOnShard("drn", second);
          return {
            request: transfer(from, to, 10, unique("t")),
            watch: watch(from, to),
          };
        },
        expected: { status: 404, error: "account_not_found" },
      },
      {
        name: `a transfer ${where} retried with its id`,
        setup: async () => {
          const { from, to } = await pair(100);
          const request = transfer(from, to, 10, unique("t"));
          const first = await send(request);
          expect(first.status).toBe(201);
          await first.body?.cancel();
          return { request, watch: watch(from, to) };
        },
        expected: { outcome: "would_replay" },
      },
      {
        name: `a transfer ${where} that reuses an id with another amount`,
        setup: async () => {
          const { from, to } = await pair(100);
          const id = unique("t");
          const first = await send(transfer(from, to, 10, id));
          await first.body?.cancel();
          return {
            request: transfer(from, to, 11, id),
            watch: watch(from, to),
          };
        },
        expected: { status: 409, error: "idempotency_conflict" },
      },
    ];
  }),
];

describe("a dry run answers what the write then does", () => {
  for (const testCase of CASES) {
    it(testCase.name, async () => {
      const { request, watch } = await testCase.setup();
      const before = await Promise.all(watch.map(stateOf));
      const dry = await outcomeOf(await send(request, DRY));
      // Nothing moved: the same answers for every path it touches.
      expect(await Promise.all(watch.map(stateOf))).toEqual(before);
      expect(dry, "dry run").toEqual(testCase.expected);
      // A second dry run is no different: the first left no trace.
      expect(await outcomeOf(await send(request, DRY))).toEqual(dry);
      const real = await outcomeOf(await send(request));
      expect(real, "the write").toEqual(testCase.expected);
    });
  }
});

describe("who may dry-run", () => {
  async function client(scope: unknown): Promise<string> {
    const name = unique("dry").toLowerCase().slice(0, 32);
    const response = await callJson("POST", "/admin/clients", { name, scope });
    expect(response.status).toBe(201);
    return (await response.json<{ token: string }>()).token;
  }

  function as(token: string, request: Sent, extra = {}): Promise<Response> {
    const body =
      request.json === undefined ? request.text : JSON.stringify(request.json);
    return callAnonymous(request.path, {
      method: request.method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(request.json === undefined
          ? {}
          : { "content-type": "application/json" }),
        ...extra,
      },
      ...(body === undefined ? {} : { body }),
    });
  }

  it("lets a read-only client dry-run, and refuses its write", async () => {
    const token = await client({ keys: ["{ro}"], readOnly: true });
    const request = { method: "PUT", path: kvPath(unique("{ro}k")), text: "v" };
    const dry = await as(token, request, DRY);
    expect(dry.status).toBe(200);
    expect(await dry.json()).toMatchObject({
      dryRun: true,
      outcome: "created",
    });
    const real = await as(token, request);
    expect(real.status).toBe(403);
    expect((await real.json<ErrorBody>()).error).toBe("forbidden");
    expect((await call(request.path)).status).toBe(404);
  });

  it("checks a dry run's scope as the write's", async () => {
    const token = await client({ keys: ["{mine}"] });
    const dry = await as(
      token,
      { method: "PUT", path: kvPath(unique("{theirs}k")), text: "v" },
      DRY,
    );
    expect(dry.status).toBe(403);
    expect((await dry.json<ErrorBody>()).error).toBe("forbidden");
  });

  it("dry-runs while the deployment is read-only, and refuses the write", async () => {
    const path = kvPath(unique("{rom}k"));
    await setConfig({ readOnly: true });
    const dry = await call(path, { method: "PUT", body: "v", headers: DRY });
    expect(dry.status).toBe(200);
    await dry.body?.cancel();
    const real = await call(path, { method: "PUT", body: "v" });
    expect(real.status).toBe(503);
    expect((await real.json<ErrorBody>()).error).toBe("read_only");
  });

  it("refuses a dry run of a route that has none, and does not run it", async () => {
    const tag = unique("nodry");
    for (const [method, path, body] of [
      ["POST", "/batch/get", { keys: [`{${tag}}a`] }],
      ["GET", kvPath(`{${tag}}a`), undefined],
      ["POST", "/transactions/read", { keys: [`{${tag}}a`] }],
    ] as const) {
      const response =
        body === undefined
          ? await call(path, { method, headers: DRY })
          : await callJson(method, path, body, DRY);
      expect(response.status, `${method} ${path}`).toBe(400);
      expect((await response.json<ErrorBody>()).error).toBe("invalid_request");
    }
  });

  it("refuses a dry-run header that is neither true nor false", async () => {
    const path = kvPath(unique("{bad}k"));
    const response = await call(path, {
      method: "PUT",
      body: "v",
      headers: { "x-stratadb-dry-run": "yes" },
    });
    expect(response.status).toBe(400);
    await response.body?.cancel();
    expect((await call(path)).status).toBe(404);
    const plain = await call(path, {
      method: "PUT",
      body: "v",
      headers: { "x-stratadb-dry-run": "false" },
    });
    expect(plain.status).toBe(201);
    await plain.body?.cancel();
  });

  it("dry-runs a large value without storing an object", async () => {
    const path = kvPath(unique("{big}k"));
    const value = "x".repeat(70 * 1024);
    const dry = await call(path, { method: "PUT", body: value, headers: DRY });
    expect(dry.status).toBe(200);
    expect(await dry.json()).toMatchObject({ outcome: "created" });
    expect((await call(path)).status).toBe(404);
    const real = await call(path, { method: "PUT", body: value });
    expect(real.status).toBe(201);
    await real.body?.cancel();
    expect(await (await call(path)).text()).toBe(value);
  });
});
