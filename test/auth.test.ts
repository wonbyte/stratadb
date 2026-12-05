import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { requireBearerToken } from "../src/auth";
import { DomainError } from "../src/errors";
import { call, callAnonymous, unique, type ErrorBody } from "./helpers";

/**
 * The token the Worker under test expects. Read from the environment rather
 * than hard-coded: a developer's local .dev.vars overrides the value that
 * vitest.config.ts sets, and the tests must pass either way.
 */
const TOKEN = env.API_TOKEN;

function withAuthorization(path: string, value: string): Promise<Response> {
  return callAnonymous(path, { headers: { authorization: value } });
}

describe("bearer authentication", () => {
  it("leaves /health open", async () => {
    const response = await callAnonymous("/health");
    expect(response.status).toBe(200);
    await response.body?.cancel();
  });

  it("accepts the configured token", async () => {
    const response = await call("/");
    expect(response.status).toBe(200);
    await response.body?.cancel();
  });

  it("accepts a lower-case scheme name", async () => {
    const response = await withAuthorization("/", `bearer ${TOKEN}`);
    expect(response.status).toBe(200);
    await response.body?.cancel();
  });

  it("answers 401 in the standard shape when the header is missing", async () => {
    const response = await callAnonymous("/");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
    const body = await response.json<ErrorBody>();
    expect(body.error).toBe("unauthorized");
    expect(body.requestId).toBe(response.headers.get("x-request-id"));
  });

  it.each([
    ["a wrong token", "Bearer wrong-token"],
    ["a token with a matching prefix", `Bearer ${TOKEN.slice(0, -1)}`],
    ["a token with a matching prefix and more", `Bearer ${TOKEN}-x`],
    ["another scheme", `Basic ${TOKEN}`],
    ["the bare token", TOKEN],
    ["an empty bearer", "Bearer "],
  ])("answers 401 for %s", async (_label, authorization) => {
    const response = await withAuthorization("/", authorization);
    expect(response.status).toBe(401);
    await response.body?.cancel();
  });

  it("protects every data route and unknown paths alike", async () => {
    const requests: [string, RequestInit][] = [
      [`/kv/${unique("k")}`, { method: "GET" }],
      [`/kv/${unique("k")}`, { method: "PUT", body: "v" }],
      [`/kv/${unique("k")}`, { method: "DELETE" }],
      [`/ledger/accounts/${unique("a")}`, { method: "PUT" }],
      [`/ledger/accounts/${unique("a")}`, { method: "GET" }],
      [`/ledger/accounts/${unique("a")}/entries`, { method: "GET" }],
      ["/ledger/transfers", { method: "POST", body: "{}" }],
      [`/ledger/transfers/${unique("t")}`, { method: "GET" }],
      ["/transactions/read", { method: "POST", body: "{}" }],
      ["/transactions/commit", { method: "POST", body: "{}" }],
      ["/admin/shards/shard-0/backup", { method: "GET" }],
      ["/admin/shards/shard-0/snapshot", { method: "POST" }],
      ["/admin/shards/shard-9/restore", { method: "POST", body: "{}" }],
      ["/admin/audit", { method: "GET" }],
      ["/admin/config", { method: "GET" }],
      ["/admin/config", { method: "PUT", body: "{}" }],
      ["/admin/shard-map", { method: "GET" }],
      ["/admin/rebalance", { method: "POST", body: "{}" }],
      ["/no-such-route", { method: "GET" }],
    ];
    for (const [path, init] of requests) {
      const response = await callAnonymous(path, init);
      expect(response.status, `${init.method} ${path}`).toBe(401);
      await response.body?.cancel();
    }
  });

  it("does not perform the write of an unauthenticated request", async () => {
    const key = unique("k");
    await (
      await callAnonymous(`/kv/${key}`, { method: "PUT", body: "v" })
    ).body?.cancel();
    const read = await call(`/kv/${key}`);
    expect(read.status).toBe(404);
    await read.body?.cancel();
  });

  it("fails closed with 503 when a token is not configured", async () => {
    const request = new Request("https://stratadb.test/", {
      headers: { authorization: "Bearer anything" },
    });
    for (const scope of ["api", "admin"] as const) {
      for (const unset of ["", undefined]) {
        // Simulates a deployment whose secret was never set. The cast is
        // needed because the generated Env type says secrets always exist.
        const env = {
          API_TOKEN: unset,
          ADMIN_TOKEN: unset,
        } as unknown as Cloudflare.Env;
        try {
          await requireBearerToken(request, env, scope, "test-request");
          expect.unreachable();
        } catch (error) {
          expect(error).toBeInstanceOf(DomainError);
          expect((error as DomainError).code).toBe("unavailable");
        }
      }
    }
  });
});

describe("separate data and admin tokens", () => {
  const adminRoutes: [string, RequestInit][] = [
    ["/admin/shard-map", { method: "GET" }],
    ["/admin/audit", { method: "GET" }],
    ["/admin/config", { method: "GET" }],
    ["/admin/config", { method: "PUT", body: "{}" }],
    ["/admin/rebalance", { method: "POST", body: "{}" }],
    ["/admin/shards/shard-0/backup", { method: "GET" }],
    ["/admin/shards/shard-0/snapshot", { method: "POST" }],
    ["/admin/shards/shard-9/restore", { method: "POST", body: "{}" }],
  ];

  it("refuses the data token on every operator route", async () => {
    for (const [path, init] of adminRoutes) {
      const response = await callAnonymous(path, {
        ...init,
        headers: { authorization: `Bearer ${env.API_TOKEN}` },
      });
      expect(response.status, `${init.method} ${path}`).toBe(401);
      await response.body?.cancel();
    }
  });

  it("refuses the admin token on data routes", async () => {
    for (const path of ["/", `/kv/${unique("k")}`, "/ledger/accounts/a"]) {
      const response = await callAnonymous(path, {
        headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
      });
      expect(response.status, path).toBe(401);
      await response.body?.cancel();
    }
  });

  it("accepts the admin token on operator routes", async () => {
    const response = await callAnonymous("/admin/config", {
      headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
    });
    expect(response.status).toBe(200);
    await response.body?.cancel();
  });

  it("no longer offers in-place platform recovery", async () => {
    for (const action of ["recover", "bookmark"]) {
      const response = await call(`/admin/shards/shard-0/${action}`, {
        method: action === "recover" ? "POST" : "GET",
        body: action === "recover" ? "{}" : null,
      });
      expect(response.status, action).toBe(404);
      await response.body?.cancel();
    }
  });
});

describe("token rotation", () => {
  const request = (token: string): Request =>
    new Request("https://stratadb/kv/k", {
      headers: { authorization: `Bearer ${token}` },
    });

  it("accepts API_TOKEN_NEXT as well as API_TOKEN while it is set", async () => {
    const rotating = {
      ...env,
      API_TOKEN_NEXT: "the-next-token",
    } as Cloudflare.Env;
    await requireBearerToken(request(TOKEN), rotating, "api", "r");
    await requireBearerToken(request("the-next-token"), rotating, "api", "r");
    await expect(
      requireBearerToken(request("the-next-token"), env, "api", "r"),
    ).rejects.toThrow(DomainError);
  });

  it("never lets the next API token open admin routes", async () => {
    const rotating = {
      ...env,
      API_TOKEN_NEXT: "the-next-token",
    } as Cloudflare.Env;
    await expect(
      requireBearerToken(request("the-next-token"), rotating, "admin", "r"),
    ).rejects.toThrow(DomainError);
  });
});
