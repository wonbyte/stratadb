import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearConfigCache,
  CONFIG_KV_KEY,
  DEFAULT_CONFIG,
} from "../../src/core/config";
import worker from "../../src/index";
import apiDoc from "../../docs/api.md?raw";
import {
  methodNameOf,
  routeNameOf,
  traceOf,
  traceparentOf,
} from "../../src/core/observability";
import { addressKey, clearThrottled } from "../../src/worker/rate-limit";
import {
  call,
  callAnonymous,
  callJson,
  unique,
  type ErrorBody,
} from "../support/helpers";
import { runtimeNow, startEarlyInWindow } from "../support/clock";

afterEach(async () => {
  await env.CONFIG.delete(CONFIG_KV_KEY);
  clearConfigCache();
  clearThrottled();
});

type WorkerRequest = Parameters<typeof worker.fetch>[0];

/** Sends an authenticated request through the Worker with a modified env. */
function callWith(
  overrides: Partial<Cloudflare.Env>,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return callAs(env.API_TOKEN, path, init, overrides);
}

/** As callWith, with `token` as the bearer token. */
function callAs(
  token: string,
  path: string,
  init: RequestInit = {},
  overrides: Partial<Cloudflare.Env> = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  // The handler only uses standard Request features.
  const request = new Request(`https://stratadb.test${path}`, {
    ...init,
    headers,
  }) as WorkerRequest;
  return worker.fetch(
    request,
    { ...env, ...overrides },
    createExecutionContext(),
  );
}

describe("methodNameOf", () => {
  it("records the methods HTTP names, and any other text as OTHER", () => {
    expect(methodNameOf("GET")).toBe("GET");
    expect(methodNameOf("DELETE")).toBe("DELETE");
    // A caller's own token, before authentication: never a dimension.
    expect(methodNameOf("X-" + "a".repeat(200))).toBe("OTHER");
    expect(methodNameOf("get")).toBe("OTHER");
  });
});

describe("routeNameOf", () => {
  it.each([
    ["/", "/"],
    ["/health", "/health"],
    ["/kv/some/secret/key", "/kv"],
    ["/kv/", "/kv"],
    ["/kv-changes", "/kv-changes"],
    ["/kv-undo", "/kv-undo"],
    ["/kv-undo/x", "other"],
    ["/kv-changes/extra", "other"],
    ["/whoami", "/whoami"],
    ["/whoami/extra", "other"],
    ["/ledger/accounts/alice", "/ledger/accounts"],
    ["/ledger/accounts/alice/entries", "/ledger/accounts/entries"],
    ["/ledger/transfers", "/ledger/transfers"],
    ["/transactions/read", "/transactions/read"],
    ["/transactions/commit", "/transactions/commit"],
    ["/transactions/other", "other"],
    ["/admin/shards/shard-0/backup", "/admin"],
    ["/admin/config", "/admin"],
    ["/mcp", "/mcp"],
    ["/leases/secret-lock", "/leases"],
    ["/leases/secret-lock/acquire", "/leases/acquire"],
    ["/leases/secret-lock/release", "/leases/release"],
    ["/leases/secret-lock/other", "other"],
    ["/queues/secret-jobs", "/queues"],
    ["/queues/secret-jobs/items", "/queues/items"],
    ["/queues/secret-jobs/claim", "/queues/claim"],
    ["/queues/secret-jobs/items/7/ack", "/queues/items/ack"],
    ["/queues/secret-jobs/items/7/extend", "/queues/items/extend"],
    ["/queues/secret-jobs/dead", "/queues/dead"],
    ["/queues/secret-jobs/dead/7", "/queues/dead/item"],
    ["/queues/secret-jobs/dead/7/requeue", "/queues/dead/requeue"],
    ["/queues/secret-jobs/items/7/other", "other"],
    ["/mcp/extra", "other"],
    ["/ledger/unknown", "other"],
    ["/nope", "other"],
    // A path that only starts like a route is no route of its own.
    ["/batch/get/extra", "other"],
    ["/transactions/read/extra", "other"],
    ["/ledger/transfers/a/b", "other"],
    ["/ledger/transfers/t-1", "/ledger/transfers/status"],
    ["/tokens", "/tokens"],
    ["/tokens/0123456789abcdef", "/tokens/id"],
    ["/ledger/accounts", "other"],
    ["/ledger/accounts/", "other"],
    ["/ledger/accounts/alice/entries/extra", "other"],
    ["/ledger/accounts/alice/other", "other"],
  ])("maps %s to %s", (path, name) => {
    expect(routeNameOf(path)).toBe(name);
  });

  it("gives every route in docs/api.md a fixed name of its own", () => {
    const routes = [
      ...new Set(
        [...apiDoc.matchAll(/`(?:GET|PUT|POST|DELETE) (\/[^`?]*)/g)].map(
          (match) => match[1] as string,
        ),
      ),
    ];
    expect(routes.length).toBeGreaterThan(20);
    for (const route of routes) {
      const path = route.replaceAll(/<[a-z]+>/g, "value-42");
      const name = routeNameOf(path);
      expect(name, route).not.toBe("other");
      expect(name, route).not.toContain("value-42");
    }
  });

  it("never lets a key or account id into the route name", () => {
    const names = new Set(
      Array.from({ length: 200 }, (_, index) =>
        routeNameOf(`/kv/customer-${index}/order-${index * 7}`),
      ),
    );
    expect([...names]).toEqual(["/kv"]);
  });
});

describe("trace context", () => {
  const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";

  it("continues a valid incoming trace", () => {
    const request = new Request("https://x.test/", {
      headers: { traceparent: `00-${TRACE_ID}-00f067aa0ba902b7-01` },
    });
    const trace = traceOf(request);
    expect(trace.traceId).toBe(TRACE_ID);
    // A new span of its own, not the caller's.
    expect(trace.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(trace.spanId).not.toBe("00f067aa0ba902b7");
    expect(traceparentOf(trace)).toBe(`00-${TRACE_ID}-${trace.spanId}-01`);
  });

  it.each([
    ["no header", undefined],
    ["garbage", "not-a-traceparent"],
    ["a wrong version", `01-${TRACE_ID}-00f067aa0ba902b7-01`],
    ["an all-zero trace id", `00-${"0".repeat(32)}-00f067aa0ba902b7-01`],
    ["an all-zero parent id", `00-${TRACE_ID}-${"0".repeat(16)}-01`],
    ["upper-case hex", `00-${TRACE_ID.toUpperCase()}-00f067aa0ba902b7-01`],
  ])("starts a new trace for %s", (_label, header) => {
    const request = new Request("https://x.test/", {
      headers: header === undefined ? {} : { traceparent: header },
    });
    const trace = traceOf(request);
    expect(trace.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(trace.traceId).not.toBe(TRACE_ID);
  });

  it("returns a traceparent on every response, errors included", async () => {
    const ok = await call("/health", {
      headers: { traceparent: `00-${TRACE_ID}-00f067aa0ba902b7-01` },
    });
    await ok.body?.cancel();
    expect(ok.headers.get("traceparent")).toMatch(
      new RegExp(`^00-${TRACE_ID}-[0-9a-f]{16}-01$`),
    );
    const notFound = await call("/nope");
    await notFound.body?.cancel();
    expect(notFound.headers.get("traceparent")).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
    );
  });
});

describe("trace id in the logs [I86]", () => {
  const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
  const PARENT_ID = "00f067aa0ba902b7";

  /** Every line logged while `send` runs, parsed. */
  async function logged(
    send: () => Promise<Response>,
  ): Promise<{ lines: Record<string, unknown>[]; raw: string }> {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const response = await send();
      await response.body?.cancel();
      const raw = spy.mock.calls.map((args) => String(args[0])).join("\n");
      const lines = spy.mock.calls.map(
        (args) => JSON.parse(String(args[0])) as Record<string, unknown>,
      );
      return { lines, raw };
    } finally {
      spy.mockRestore();
    }
  }

  function requestLine(
    lines: Record<string, unknown>[],
  ): Record<string, unknown> {
    const line = lines.find((entry) => entry["message"] === "request");
    if (line === undefined) {
      throw new Error("no request line was logged");
    }
    return line;
  }

  it("logs a well-formed traceparent's trace id, and never the header", async () => {
    const header = `00-${TRACE_ID}-${PARENT_ID}-01`;
    const { lines, raw } = await logged(() =>
      call(`/kv/${unique("trace")}`, {
        headers: { traceparent: header, tracestate: "vendor=secret-state" },
      }),
    );
    expect(requestLine(lines)["traceId"]).toBe(TRACE_ID);
    // Only the trace id: never the header whole, its parent id or tracestate.
    expect(raw).not.toContain(header);
    expect(raw).not.toContain(PARENT_ID);
    expect(raw).not.toContain("secret-state");
    expect(raw).not.toContain("traceparent");
  });

  it.each([
    ["a wrong version", `ff-${TRACE_ID}-${PARENT_ID}-01`],
    ["an all-zero trace id", `00-${"0".repeat(32)}-${PARENT_ID}-01`],
    ["an all-zero parent id", `00-${TRACE_ID}-${"0".repeat(16)}-01`],
    ["upper-case hex", `00-${TRACE_ID.toUpperCase()}-${PARENT_ID}-01`],
    ["a short trace id", `00-${TRACE_ID.slice(1)}-${PARENT_ID}-01`],
    ["three-digit flags", `00-${TRACE_ID}-${PARENT_ID}-011`],
    ["a trailing field", `00-${TRACE_ID}-${PARENT_ID}-01-extra`],
    [
      "two headers joined",
      `00-${TRACE_ID}-${PARENT_ID}-01, 00-${TRACE_ID}-${PARENT_ID}-01`,
    ],
  ])("ignores %s, and the request proceeds", async (_label, header) => {
    let status = 0;
    const { lines, raw } = await logged(async () => {
      const response = await call(`/kv/${unique("trace")}`, {
        headers: { traceparent: header },
      });
      status = response.status;
      return response;
    });
    // Fails open: answered as without the header (a missing key).
    expect(status).toBe(404);
    const traceId = requestLine(lines)["traceId"];
    // A trace of the request's own, nothing taken from the header.
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(traceId).not.toBe(TRACE_ID);
    expect(raw).not.toContain(TRACE_ID);
    expect(raw).not.toContain(TRACE_ID.toUpperCase());
  });

  it("logs a well-formed x-request-id beside its own request id, and ignores another", async () => {
    const { lines } = await logged(() =>
      call(`/kv/${unique("trace")}`, {
        headers: { "x-request-id": "agent-step-7" },
      }),
    );
    const line = requestLine(lines);
    expect(line["clientRequestId"]).toBe("agent-step-7");
    expect(line["requestId"]).not.toBe("agent-step-7");
    const bad = await logged(() =>
      call(`/kv/${unique("trace")}`, { headers: { "x-request-id": "a b/c" } }),
    );
    expect(requestLine(bad.lines)["clientRequestId"]).toBeUndefined();
  });

  it("sends no CORS header, and never the caller's parent id back", async () => {
    const response = await call(`/kv/${unique("trace")}`, {
      headers: {
        traceparent: `00-${TRACE_ID}-${PARENT_ID}-01`,
        origin: "https://agent.example",
      },
    });
    await response.body?.cancel();
    const returned = response.headers.get("traceparent") ?? "";
    expect(returned).not.toContain(PARENT_ID);
    for (const [name] of response.headers) {
      expect(name.startsWith("access-control-")).toBe(false);
    }
  });
});

describe("response hardening", () => {
  it("sets nosniff and a cache policy on every kind of response", async () => {
    const responses = [
      await call("/health"),
      await call("/"),
      await call("/nope"),
      await call(`/kv/${unique("k")}`),
      await call(`/kv/${unique("k")}`, { method: "PUT", body: "v" }),
      await callJson("PUT", `/ledger/accounts/${unique("a")}`, {}),
    ];
    for (const response of responses) {
      await response.body?.cancel();
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("cache-control")).not.toBeNull();
      expect(response.headers.get("x-request-id")).not.toBeNull();
    }
  });
});

interface DataPoint {
  indexes?: unknown[];
  blobs?: unknown[];
  doubles?: number[];
}

function recordingMetrics(): {
  points: DataPoint[];
  METRICS: AnalyticsEngineDataset;
} {
  const points: DataPoint[] = [];
  return {
    points,
    METRICS: {
      writeDataPoint: (point?: DataPoint) => {
        points.push(point ?? {});
      },
    },
  };
}

describe("request metrics", () => {
  it("records one data point per request, by route and not by key", async () => {
    const { points, METRICS } = recordingMetrics();
    const key = unique("metric-key");
    const put = await callWith({ METRICS }, `/kv/${key}`, {
      method: "PUT",
      body: "v",
    });
    await put.body?.cancel();
    const get = await callWith({ METRICS }, `/kv/${key}`);
    await get.body?.cancel();
    const missing = await callWith({ METRICS }, "/nope");
    await missing.body?.cancel();

    // blob6 is the caller (none here), blob7 the data centre.
    expect(points.map((point) => point.blobs?.slice(0, 6))).toEqual([
      ["/kv", "PUT", "201", "2xx", "", ""],
      ["/kv", "GET", "200", "2xx", "miss", ""],
      ["other", "GET", "404", "4xx", "", ""],
    ]);
    // blob8 the client, blob9 the kind of credential, blob10 the error code.
    expect(points.map((point) => point.blobs?.slice(7))).toEqual([
      ["default", "api-token", ""],
      ["default", "api-token", ""],
      ["default", "api-token", "not_found"],
    ]);
    expect(points.every((point) => point.blobs?.length === 10)).toBe(true);
    for (const point of points) {
      expect(point.indexes).toHaveLength(1);
      expect(point.doubles?.[0]).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(point)).not.toContain(key);
    }
  });

  it("records failures too, including unauthenticated requests", async () => {
    const { points, METRICS } = recordingMetrics();
    const request = new Request("https://stratadb.test/") as WorkerRequest;
    const response = await worker.fetch(
      request,
      { ...env, METRICS },
      createExecutionContext(),
    );
    await response.body?.cancel();
    expect(response.status).toBe(401);
    expect(points[0]?.blobs?.slice(0, 5)).toEqual([
      "/",
      "GET",
      "401",
      "4xx",
      "",
    ]);
    // No client and no credential: only the error code says why.
    expect(points[0]?.blobs?.slice(7)).toEqual(["", "", "unauthorized"]);
  });

  it("names the client, its kind of credential and the error code, never a key or token", async () => {
    const name = unique("metrics-agent");
    const created = await callJson("POST", "/admin/clients", {
      name,
      scope: { keys: [`{${name}}:`], ledger: "none" },
      policy: { delegation: true },
    });
    expect(created.status).toBe(201);
    const { token } = await created.json<{ token: string }>();
    const minted = await callAs(token, "/tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "worker" }),
    });
    expect(minted.status).toBe(201);
    const child = await minted.json<{ token: string }>();

    const { points, METRICS } = recordingMetrics();
    const mine = `{${name}}:a`;
    const theirs = unique("{elsewhere}:b");
    for (const [credential, path] of [
      [token, `/kv/${encodeURIComponent(mine)}`],
      [token, `/kv/${encodeURIComponent(theirs)}`],
      [child.token, `/kv/${encodeURIComponent(mine)}`],
    ] as const) {
      const response = await callAs(
        credential,
        path,
        {
          method: "PUT",
          body: "v",
          headers: { "idempotency-key": unique("m") },
        },
        { METRICS },
      );
      await response.body?.cancel();
    }
    expect(
      points.map((point) => [
        point.blobs?.[2],
        ...(point.blobs?.slice(7) ?? []),
      ]),
    ).toEqual([
      ["201", name, "client-token", ""],
      ["403", name, "client-token", "forbidden"],
      ["200", name, "delegated-token", ""],
    ]);
    for (const point of points) {
      const text = JSON.stringify(point);
      expect(text).not.toContain(mine);
      expect(text).not.toContain(theirs);
      expect(text).not.toContain(token);
      expect(text).not.toContain(child.token);
    }
  });

  it("counts a rate-limited request against its client", async () => {
    const { points, METRICS } = recordingMetrics();
    const { RATE_LIMITER } = fixedLimiter(false);
    const response = await callWith({ METRICS, RATE_LIMITER }, "/", {
      headers: FROM_INTERNET,
    });
    expect(response.status).toBe(429);
    await response.body?.cancel();
    expect(points[0]?.blobs?.slice(7)).toEqual([
      "default",
      "api-token",
      "rate_limited",
    ]);
  });

  it("does not fail the request when a metric cannot be written", async () => {
    const METRICS: AnalyticsEngineDataset = {
      writeDataPoint: () => {
        throw new Error("analytics is down");
      },
    };
    const response = await callWith({ METRICS }, "/health");
    expect(response.status).toBe(200);
    await response.body?.cancel();
  });
});

function fixedLimiter(success: boolean): {
  keys: string[];
  RATE_LIMITER: RateLimit;
} {
  const keys: string[] = [];
  return {
    keys,
    RATE_LIMITER: {
      limit: ({ key }: { key: string }) => {
        keys.push(key);
        return Promise.resolve({ success });
      },
    },
  };
}

const FROM_INTERNET = { "cf-connecting-ip": "203.0.113.9" };

describe("rate limiting", () => {
  it("answers 429 with Retry-After once a client is over its limit", async () => {
    const { keys, RATE_LIMITER } = fixedLimiter(false);
    const response = await callWith({ RATE_LIMITER }, "/", {
      headers: FROM_INTERNET,
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("1");
    const body = await response.json<ErrorBody>();
    expect(body.error).toBe("rate_limited");
    expect(body.requestId).toBe(response.headers.get("x-request-id"));
    // An authenticated request counts against its client, not its address.
    expect(keys).toEqual(["client:default"]);
  });

  it("lets a client under its limit through", async () => {
    const { RATE_LIMITER } = fixedLimiter(true);
    const response = await callWith({ RATE_LIMITER }, "/", {
      headers: FROM_INTERNET,
    });
    expect(response.status).toBe(200);
    await response.body?.cancel();
  });

  it("counts a failed authentication against its address, so token guessing is throttled", async () => {
    for (const [success, status] of [
      [false, 429],
      [true, 401],
    ] as const) {
      const { keys, RATE_LIMITER } = fixedLimiter(success);
      const request = new Request("https://stratadb.test/", {
        headers: { ...FROM_INTERNET, authorization: "Bearer wrong" },
      }) as WorkerRequest;
      const response = await worker.fetch(
        request,
        { ...env, RATE_LIMITER },
        createExecutionContext(),
      );
      expect(response.status).toBe(status);
      await response.body?.cancel();
      expect(keys).toEqual(["203.0.113.9"]);
    }
  });

  it("does not let failed attempts from a shared address throttle the clients behind it", async () => {
    // The address is over its limit, as when an anonymous caller floods
    // from an egress address that other callers share.
    const keys: string[] = [];
    const RATE_LIMITER: RateLimit = {
      limit: ({ key }: { key: string }) => {
        keys.push(key);
        return Promise.resolve({ success: key.startsWith("client:") });
      },
    };
    const anonymous = new Request("https://stratadb.test/", {
      headers: FROM_INTERNET,
    }) as WorkerRequest;
    const refused = await worker.fetch(
      anonymous,
      { ...env, RATE_LIMITER },
      createExecutionContext(),
    );
    expect(refused.status).toBe(429);
    await refused.body?.cancel();
    const response = await callWith({ RATE_LIMITER }, "/", {
      headers: FROM_INTERNET,
    });
    expect(response.status).toBe(200);
    await response.body?.cancel();
    expect(keys).toEqual(["203.0.113.9", "client:default"]);
  });

  it("refuses a guessing address's client tokens before looking them up", async () => {
    clearThrottled();
    const keys: string[] = [];
    let allowAddress = false;
    const RATE_LIMITER: RateLimit = {
      limit: ({ key }: { key: string }) => {
        keys.push(key);
        return Promise.resolve({
          success: key.startsWith("client:") || allowAddress,
        });
      },
    };
    const lookups: string[] = [];
    const CONFIG = new Proxy(env.CONFIG, {
      get(target, property) {
        if (property === "get") {
          return (name: string, options?: unknown) => {
            if (name.startsWith("client:")) {
              lookups.push(name);
            }
            return target.get(name, options as KVNamespaceGetOptions<"json">);
          };
        }
        const member: unknown = Reflect.get(target, property, target);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
    const send = (authorization: string | null) =>
      worker.fetch(
        new Request("https://stratadb.test/", {
          headers: {
            ...FROM_INTERNET,
            ...(authorization === null ? {} : { authorization }),
          },
        }) as WorkerRequest,
        { ...env, RATE_LIMITER, CONFIG },
        createExecutionContext(),
      );
    const madeUp = () =>
      `Bearer sdb_${unique("guess").toLowerCase()}_${"x".repeat(43)}`;

    // The address goes over its limit.
    const first = await send(null);
    expect(first.status).toBe(429);
    await first.body?.cancel();
    // A made-up client token from it is counted first, and refused without
    // a lookup.
    const guess = await send(madeUp());
    expect(guess.status).toBe(429);
    await guess.body?.cancel();
    expect(lookups).toEqual([]);
    expect(keys).toEqual(["203.0.113.9", "203.0.113.9"]);
    // The shared token needs no lookup and is not held up.
    const shared = await send(`Bearer ${env.API_TOKEN}`);
    expect(shared.status).toBe(200);
    await shared.body?.cancel();
    // Once the address is under its limit again, a guess is looked up and
    // counted once.
    allowAddress = true;
    keys.length = 0;
    const later = await send(madeUp());
    expect(later.status).toBe(401);
    await later.body?.cancel();
    expect(lookups).toHaveLength(1);
    expect(keys).toEqual(["203.0.113.9"]);
  });

  it("never limits /health", async () => {
    const { keys, RATE_LIMITER } = fixedLimiter(false);
    const response = await callWith({ RATE_LIMITER }, "/health", {
      headers: FROM_INTERNET,
    });
    expect(response.status).toBe(200);
    await response.body?.cancel();
    expect(keys).toEqual([]);
  });

  it("counts failed authentications from one IPv6 /48 together", async () => {
    // Before, each address (then each /64) counted apart, so a caller could
    // rotate through its block to keep guessing tokens (found by the
    // security audit).
    const { keys, RATE_LIMITER } = fixedLimiter(true);
    for (const address of ["2001:db8:1:2::1", "2001:db8:1:ff02::9"]) {
      const request = new Request("https://stratadb.test/", {
        headers: { "cf-connecting-ip": address, authorization: "Bearer wrong" },
      }) as WorkerRequest;
      const response = await worker.fetch(
        request,
        { ...env, RATE_LIMITER },
        createExecutionContext(),
      );
      expect(response.status).toBe(401);
      await response.body?.cancel();
    }
    expect(keys).toEqual(["2001:db8:1::/48", "2001:db8:1::/48"]);
  });

  it.each([
    ["203.0.113.9", "203.0.113.9"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1::/48"],
    ["2001:0DB8:0001:0002::", "2001:db8:1::/48"],
    ["2001:db8::1", "2001:db8:0::/48"],
    ["::1", "0:0:0::/48"],
    ["::ffff:192.0.2.1", "192.0.2.1"],
  ])("keys the address %s as %s", (address, key) => {
    expect(addressKey(address)).toBe(key);
  });

  it("gives service-binding calls their own budget, per caller", async () => {
    const perAddress = fixedLimiter(false);
    const perCaller = fixedLimiter(true);
    const response = await callWith(
      {
        RATE_LIMITER: perAddress.RATE_LIMITER,
        CALLER_RATE_LIMITER: perCaller.RATE_LIMITER,
      },
      "/",
      { headers: { "x-stratadb-caller": "cron" } },
    );
    expect(response.status).toBe(200);
    await response.body?.cancel();
    expect(perAddress.keys).toEqual([]);
    const untagged = await callWith(
      { CALLER_RATE_LIMITER: perCaller.RATE_LIMITER },
      "/",
    );
    await untagged.body?.cancel();
    expect(perCaller.keys).toEqual(["caller:cron", "caller:untagged"]);
  });

  it("cuts off a service-binding caller that runs away", async () => {
    const { RATE_LIMITER } = fixedLimiter(false);
    const response = await callWith(
      { CALLER_RATE_LIMITER: RATE_LIMITER },
      "/",
      {
        headers: { "x-stratadb-caller": "queue" },
      },
    );
    expect(response.status).toBe(429);
    expect((await response.json<ErrorBody>()).error).toBe("rate_limited");
  });

  it("fails open when the limiter itself is unavailable", async () => {
    const RATE_LIMITER: RateLimit = {
      limit: () => Promise.reject(new Error("limiter is down")),
    };
    const response = await callWith({ RATE_LIMITER }, "/", {
      headers: FROM_INTERNET,
    });
    expect(response.status).toBe(200);
    await response.body?.cancel();
  });

  it("can be switched off in the runtime configuration", async () => {
    await (
      await callJson("PUT", "/admin/config", {
        ...DEFAULT_CONFIG,
        rateLimitEnabled: false,
      })
    ).body?.cancel();
    const { keys, RATE_LIMITER } = fixedLimiter(false);
    const response = await callWith({ RATE_LIMITER }, "/", {
      headers: FROM_INTERNET,
    });
    expect(response.status).toBe(200);
    await response.body?.cancel();
    expect(keys).toEqual([]);
  });

  it("is enforced by the real binding as configured", async () => {
    // The binding in cloudflare.config.ts allows 600 requests per minute per
    // key. Send more failed attempts than that from one address.
    const LIMIT = 600;
    const address = { "cf-connecting-ip": "198.51.100.77" };
    const statuses = new Map<number, number>();
    // The local limiter counts in fixed windows aligned to the wall clock
    // (window = floor(now / period)). A burst that crosses a window
    // boundary starts counting again from zero partway through and can
    // see up to twice the limit allowed. So start the burst early in a
    // window, waiting for the next one if this one is nearly over.
    const windowAtStart = await startEarlyInWindow(
      RATE_LIMIT_PERIOD_MS,
      MIN_WINDOW_REMAINING_MS,
    );
    for (let batch = 0; batch < 7; batch++) {
      const responses = await Promise.all(
        Array.from({ length: 100 }, () =>
          callAnonymous("/", { headers: address }),
        ),
      );
      for (const response of responses) {
        await response.body?.cancel();
        statuses.set(response.status, (statuses.get(response.status) ?? 0) + 1);
      }
    }
    expect(rateLimitWindow(runtimeNow())).toBe(windowAtStart);
    expect(statuses.get(401)).toBeLessThanOrEqual(LIMIT);
    expect(statuses.get(429) ?? 0).toBeGreaterThanOrEqual(100);
    // An authenticated client at the same address is unaffected.
    const same = await call("/", { headers: address });
    expect(same.status).toBe(200);
    await same.body?.cancel();
    // So is another address.
    const other = await callAnonymous("/", {
      headers: { "cf-connecting-ip": "198.51.100.78" },
    });
    expect(other.status).toBe(401);
    await other.body?.cancel();
  });
});

/** The rate limit binding's period, as configured in cloudflare.config.ts. */
const RATE_LIMIT_PERIOD_MS = 60_000;

/**
 * Time a burst must have left in the current window before it starts. The
 * 700-request burst takes a few seconds on a slow CI runner; this leaves a
 * wide margin while keeping the longest wait well inside the test timeout.
 */
const MIN_WINDOW_REMAINING_MS = 15_000;

/** The local limiter's window number at a given time. */
function rateLimitWindow(nowMs: number): number {
  return Math.floor(nowMs / RATE_LIMIT_PERIOD_MS);
}
