import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { EXAMPLE_TOKENS, requireBearerToken } from "../../src/worker/auth";
import devVarsExample from "../../.dev.vars.example?raw";
import {
  clearClientCache,
  createClient as createStoredClient,
  MAX_CREATE_CLIENT_BODY_BYTES,
  MAX_SCOPE_PREFIXES,
} from "../../src/worker/clients";
import { sha256Hex } from "../../src/core/digest";
import { DomainError } from "../../src/core/errors";
import { MAX_ID_BYTES, MAX_KEY_BYTES } from "../../src/core/validation";
import {
  call,
  callAnonymous,
  callJson,
  unique,
  type ErrorBody,
} from "../support/helpers";

/** The token the Worker under test expects (vitest.config.ts sets it). */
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

describe("refusing equal data and admin tokens", () => {
  it.each([
    ["API_TOKEN and ADMIN_TOKEN", { ADMIN_TOKEN: "same-value" }],
    [
      "API_TOKEN_NEXT and ADMIN_TOKEN",
      { API_TOKEN_NEXT: "next-value", ADMIN_TOKEN: "next-value" },
    ],
    [
      "API_TOKEN and ADMIN_TOKEN_NEXT",
      { ADMIN_TOKEN: "admin-value", ADMIN_TOKEN_NEXT: "same-value" },
    ],
  ])(
    "answers 503 on both kinds of route when %s are equal",
    async (_label, secrets) => {
      const misconfigured = {
        ...env,
        API_TOKEN: "same-value",
        ...secrets,
      } as Cloudflare.Env;
      for (const [scope, presented] of [
        ["api", "same-value"],
        ["admin", misconfigured.ADMIN_TOKEN],
      ] as const) {
        const request = new Request("https://stratadb.test/", {
          headers: { authorization: `Bearer ${presented}` },
        });
        try {
          await requireBearerToken(request, misconfigured, scope, "r");
          expect.unreachable();
        } catch (error) {
          expect(error).toBeInstanceOf(DomainError);
          expect((error as DomainError).code).toBe("unavailable");
        }
      }
    },
  );

  it("accepts distinct tokens, with or without their _NEXT", async () => {
    const configured = {
      ...env,
      API_TOKEN: "data-value",
      API_TOKEN_NEXT: "data-next",
      ADMIN_TOKEN: "admin-value",
    } as Cloudflare.Env;
    const request = new Request("https://stratadb.test/", {
      headers: { authorization: "Bearer data-next" },
    });
    expect(
      await requireBearerToken(request, configured, "api", "r"),
    ).toMatchObject({ client: "default" });
  });
});

describe("refusing the public example tokens", () => {
  type Secrets = Cloudflare.Env & {
    API_TOKEN_NEXT?: string;
    ADMIN_TOKEN_NEXT?: string;
  };

  it("lists exactly the tokens in .dev.vars.example", () => {
    const values = devVarsExample
      .split("\n")
      .filter((line) => /^[A-Z_]+=/.test(line))
      .map((line) => line.slice(line.indexOf("=") + 1).trim());
    expect(new Set(values)).toEqual(new Set(EXAMPLE_TOKENS));
  });

  it.each<[string, Partial<Secrets>]>([
    ["API_TOKEN", { API_TOKEN: "local-dev-token" }],
    ["ADMIN_TOKEN", { ADMIN_TOKEN: "local-admin-token" }],
    ["API_TOKEN_NEXT", { API_TOKEN_NEXT: "local-dev-token" }],
    ["ADMIN_TOKEN_NEXT", { ADMIN_TOKEN_NEXT: "local-admin-token" }],
  ])(
    "answers 503 on a deployment's address when %s is an example",
    async (_label, secrets) => {
      const exposed: Secrets = {
        ...env,
        API_TOKEN: "data-value",
        ADMIN_TOKEN: "admin-value",
        ...secrets,
      };
      for (const [scope, presented] of [
        ["api", exposed.API_TOKEN],
        ["admin", exposed.ADMIN_TOKEN],
      ] as const) {
        const request = new Request("https://stratadb.example.workers.dev/", {
          headers: { authorization: `Bearer ${presented}` },
        });
        const refusal = requireBearerToken(request, exposed, scope, "r");
        await expect(refusal).rejects.toBeInstanceOf(DomainError);
        await expect(refusal).rejects.toMatchObject({ code: "unavailable" });
      }
    },
  );

  it.each(["localhost:8787", "127.0.0.1:8787", "[::1]:8787"])(
    "accepts them on %s, for npm run dev",
    async (host) => {
      const local: Secrets = {
        ...env,
        API_TOKEN: "local-dev-token",
        ADMIN_TOKEN: "local-admin-token",
      };
      const request = new Request(`http://${host}/`, {
        headers: { authorization: "Bearer local-admin-token" },
      });
      expect(
        await requireBearerToken(request, local, "admin", "r"),
      ).toMatchObject({ client: "admin" });
    },
  );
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

describe("per-client tokens", () => {
  async function createClient(
    name: string,
  ): Promise<{ name: string; token: string }> {
    const response = await callJson("POST", "/admin/clients", { name });
    expect(response.status).toBe(201);
    return response.json();
  }

  it("issues a token that opens the data routes, not the operator ones", async () => {
    const name = unique("app").toLowerCase().slice(0, 32);
    const { token } = await createClient(name);
    expect(token.startsWith(`sdb_${name}_`)).toBe(true);
    const data = await withAuthorization("/", `Bearer ${token}`);
    expect(data.status).toBe(200);
    await data.body?.cancel();
    const admin = await withAuthorization("/admin/clients", `Bearer ${token}`);
    expect(admin.status).toBe(401);
    await admin.body?.cancel();
  });

  it("lists clients without their tokens", async () => {
    const name = unique("listed").toLowerCase().slice(0, 32);
    const { token } = await createClient(name);
    const response = await call("/admin/clients");
    const text = await response.text();
    expect(text).not.toContain(token);
    const { clients } = JSON.parse(text) as {
      clients: { name: string; createdAt: number }[];
    };
    expect(clients.find((client) => client.name === name)?.createdAt).toEqual(
      expect.any(Number),
    );
  });

  it("refuses a second client of the same name, and bad names", async () => {
    const name = unique("dup").toLowerCase().slice(0, 32);
    await createClient(name);
    const again = await callJson("POST", "/admin/clients", { name });
    expect(again.status).toBe(409);
    expect((await again.json<ErrorBody>()).error).toBe("client_exists");
    for (const bad of ["default", "admin", "Upper", "", "x".repeat(33), 7]) {
      const response = await callJson("POST", "/admin/clients", {
        name: bad,
      });
      expect(response.status, String(bad)).toBe(400);
      await response.body?.cancel();
    }
  });

  it("answers client_exists to a creation that lost a race for its name", async () => {
    // Two creations of one name could both pass the existence check; the
    // one written first then handed out a token that no longer worked.
    const config = env.CONFIG;
    const name = unique("race").toLowerCase().slice(0, 32);
    const racing = {
      CONFIG: {
        get: config.get.bind(config),
        async put(key: string, value: string, options?: KVNamespacePutOptions) {
          await config.put(key, value, options);
          // The other creation's write lands just after this one's.
          await config.put(
            key,
            JSON.stringify({ hash: "0".repeat(64), createdAt: 1 }),
          );
        },
      },
    } as unknown as Cloudflare.Env;
    await expect(createStoredClient(racing, name)).rejects.toMatchObject({
      code: "client_exists",
    });
    await config.delete(`client:${name}`);
  });

  it("stops accepting a revoked token", async () => {
    const name = unique("gone").toLowerCase().slice(0, 32);
    const { token } = await createClient(name);
    const revoke = await call(`/admin/clients/${name}`, { method: "DELETE" });
    expect(revoke.status).toBe(204);
    // Revoking clears this Worker's cached copy at once; other Workers
    // follow within about two minutes.
    const after = await withAuthorization("/", `Bearer ${token}`);
    expect(after.status).toBe(401);
    await after.body?.cancel();
    // Revoking is idempotent.
    const twice = await call(`/admin/clients/${name}`, { method: "DELETE" });
    expect(twice.status).toBe(204);
    await twice.body?.cancel();
  });

  it("rejects a forged token for a real client", async () => {
    const name = unique("real").toLowerCase().slice(0, 32);
    const { token } = await createClient(name);
    const forged = `${token.slice(0, -4)}AAAA`;
    const response = await withAuthorization("/", `Bearer ${forged}`);
    expect(response.status).toBe(401);
    await response.body?.cancel();
  });

  it("does not let made-up client names push real clients out of the cache", async () => {
    const name = unique("kept").toLowerCase().slice(0, 32);
    const { token } = await createClient(name);
    const lookups: string[] = [];
    const counting = {
      ...env,
      CONFIG: {
        get: (key: string, options: KVNamespaceGetOptions<"json">) => {
          lookups.push(key);
          return env.CONFIG.get(key, options);
        },
      },
    } as unknown as Cloudflare.Env;
    const authenticate = (bearer: string) =>
      requireBearerToken(
        new Request("https://stratadb.test/", {
          headers: { authorization: `Bearer ${bearer}` },
        }),
        counting,
        "api",
        "r",
      );
    expect(await authenticate(token)).toMatchObject({ client: name });
    for (let guess = 0; guess < 1_100; guess++) {
      await authenticate(`sdb_madeup-${guess}_${"x".repeat(43)}`).catch(
        () => undefined,
      );
    }
    lookups.length = 0;
    expect(await authenticate(token)).toMatchObject({ client: name });
    expect(lookups).toEqual([]);
  });

  it("looks up no record for a malformed token", async () => {
    // Before, a malformed token looked up the default name's record without
    // waiting for the throttle, so once that miss was pushed out of the
    // cache a throttled address could still cost KV reads (found by the
    // security audit).
    const lookups: string[] = [];
    const counting = {
      ...env,
      CONFIG: {
        get: (key: string, options: KVNamespaceGetOptions<"json">) => {
          lookups.push(key);
          return env.CONFIG.get(key, options);
        },
      },
    } as unknown as Cloudflare.Env;
    const authenticate = (bearer: string) =>
      requireBearerToken(
        new Request("https://stratadb.test/", {
          headers: { authorization: `Bearer ${bearer}` },
        }),
        counting,
        "api",
        "r",
      ).catch(() => undefined);
    // Push any remembered miss for the default name out of the cache.
    for (let guess = 0; guess < 150; guess++) {
      await authenticate(`sdb_evict-${guess}_${"x".repeat(43)}`);
    }
    lookups.length = 0;
    for (const malformed of ["not-a-client-token", "sdb_x_short"]) {
      await authenticate(malformed);
    }
    expect(lookups).toEqual([]);
  });

  it("names the client in the request's identity", async () => {
    const name = unique("who").toLowerCase().slice(0, 32);
    const { token } = await createClient(name);
    const request = new Request("https://stratadb.test/", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(await requireBearerToken(request, env, "api", "r")).toMatchObject({
      client: name,
      scope: { keys: null, ledger: "write", accounts: null, readOnly: false },
      auth: "client-token",
    });
    const shared = new Request("https://stratadb.test/", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(await requireBearerToken(shared, env, "api", "r")).toMatchObject({
      client: "default",
      scope: { keys: null, ledger: "system", readOnly: false },
      auth: "api-token",
    });
    const admin = new Request("https://stratadb.test/admin/clients", {
      headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
    });
    expect(await requireBearerToken(admin, env, "admin", "r")).toMatchObject({
      client: "admin",
      auth: "admin-token",
    });
  });
});

describe("client scopes", () => {
  async function scoped(scope: unknown): Promise<string> {
    const name = unique("scoped").toLowerCase().slice(0, 32);
    const response = await callJson("POST", "/admin/clients", { name, scope });
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json<{ token: string }>()).token;
  }

  function as(
    token: string,
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    return callAnonymous(path, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  }

  async function status(response: Promise<Response>): Promise<number> {
    const answered = await response;
    await answered.body?.cancel();
    return answered.status;
  }

  it("keeps a client inside its key prefixes, on every key route", async () => {
    const tag = unique("app").toLowerCase();
    const token = await scoped({ keys: [`{${tag}}:`], ledger: "none" });
    const mine = `{${tag}}:a`;
    const theirs = `{${unique("other")}}:a`;
    expect(
      await status(as(token, `/kv/${mine}`, { method: "PUT", body: "1" })),
    ).toBe(201);
    expect(await status(as(token, `/kv/${mine}`))).toBe(200);
    for (const [path, init] of [
      [`/kv/${encodeURIComponent(theirs)}`, {}],
      [`/kv/${encodeURIComponent(theirs)}`, { method: "PUT", body: "x" }],
      [`/kv/${encodeURIComponent(theirs)}`, { method: "DELETE" }],
      [`/kv?prefix=${encodeURIComponent(`{${tag}`)}`, {}],
      [`/kv-changes?prefix=${encodeURIComponent(`{${tag}`)}`, {}],
      [`/kv-changes?prefix=${encodeURIComponent(theirs)}`, {}],
      [
        "/batch/get",
        { method: "POST", body: JSON.stringify({ keys: [mine, theirs] }) },
      ],
      [
        "/transactions/commit",
        {
          method: "POST",
          headers: { "idempotency-key": unique("i") },
          body: JSON.stringify({ writes: [{ key: theirs, value: "x" }] }),
        },
      ],
      [
        "/transactions/read",
        { method: "POST", body: JSON.stringify({ keys: [theirs] }) },
      ],
    ] as [string, RequestInit][]) {
      const response = await as(token, path, init);
      expect(response.status, `${init.method ?? "GET"} ${path}`).toBe(403);
      expect((await response.json<ErrorBody>()).error).toBe("forbidden");
    }
    expect(
      await status(as(token, `/kv?prefix=${encodeURIComponent(`{${tag}}:`)}`)),
    ).toBe(200);
    expect(
      await status(
        as(token, `/kv-changes?prefix=${encodeURIComponent(`{${tag}}:`)}`),
      ),
    ).toBe(200);
    // Ledger access "none".
    expect(await status(as(token, `/ledger/accounts/${unique("acct")}`))).toBe(
      403,
    );
  });

  it("lets only system clients transfer out of a system account", async () => {
    const plain = await scoped(undefined);
    const minter = await scoped({ ledger: "system" });
    const bank = unique("bank");
    const alice = unique("alice");
    expect(
      await status(
        call(`/ledger/accounts/${bank}`, {
          method: "PUT",
          body: JSON.stringify({ kind: "system" }),
        }),
      ),
    ).toBe(201);
    expect(
      await status(
        as(plain, `/ledger/accounts/${alice}`, { method: "PUT", body: "{}" }),
      ),
    ).toBe(201);
    const transfer = (token: string, from: string, to: string) =>
      as(token, "/ledger/transfers", {
        method: "POST",
        headers: { "idempotency-key": unique("t") },
        body: JSON.stringify({ fromAccount: from, toAccount: to, amount: 500 }),
      });

    // A "write" token cannot mint: the system account is not debited.
    const refused = await transfer(plain, bank, alice);
    expect(refused.status).toBe(403);
    expect((await refused.json<ErrorBody>()).error).toBe("forbidden");
    const before = await as(plain, `/ledger/accounts/${alice}`);
    expect((await before.json<{ balance: number }>()).balance).toBe(0);

    // A "system" token can, and a "write" token still moves user money.
    expect(await status(transfer(minter, bank, alice))).toBe(201);
    expect(await status(transfer(plain, alice, bank))).toBe(201);
  });

  it("lets only the default token and system clients open system accounts", async () => {
    const plain = await scoped(undefined);
    const reader = await scoped({ ledger: "read" });
    const minter = await scoped({ ledger: "system" });
    const body = JSON.stringify({ kind: "system" });
    expect(
      await status(
        as(plain, `/ledger/accounts/${unique("mint")}`, {
          method: "PUT",
          body,
        }),
      ),
    ).toBe(403);
    expect(
      await status(
        as(plain, `/ledger/accounts/${unique("user")}`, {
          method: "PUT",
          body: "{}",
        }),
      ),
    ).toBe(201);
    expect(
      await status(
        as(reader, `/ledger/accounts/${unique("user")}`, {
          method: "PUT",
          body: "{}",
        }),
      ),
    ).toBe(403);
    expect(await status(as(reader, `/ledger/accounts/${unique("none")}`))).toBe(
      404,
    );
    expect(
      await status(
        as(minter, `/ledger/accounts/${unique("mint")}`, {
          method: "PUT",
          body,
        }),
      ),
    ).toBe(201);
    expect(
      await status(
        call(`/ledger/accounts/${unique("mint")}`, { method: "PUT", body }),
      ),
    ).toBe(201);
  });

  it("gives a scope that leaves out ledger no ledger access", async () => {
    // Before, a scope naming only key prefixes fell back to ledger
    // "write" on every account (found by the security audit).
    const name = unique("keysonly").toLowerCase().slice(0, 32);
    const created = await callJson("POST", "/admin/clients", {
      name,
      scope: { keys: ["{keysonly:"] },
    });
    expect(created.status).toBe(201);
    const { token, scope } = await created.json<{
      token: string;
      scope: { ledger: string };
    }>();
    expect(scope.ledger).toBe("none");
    const id = unique("keysonly-acct");
    expect(
      await status(
        as(token, `/ledger/accounts/${id}`, { method: "PUT", body: "{}" }),
      ),
    ).toBe(403);
    expect(await status(as(token, `/ledger/accounts/${id}`))).toBe(403);
  });

  it("keeps a ledger client inside its account prefixes", async () => {
    // Before account scopes, a client limited to its own keys could still
    // debit any account (found in review).
    const shop = await scoped({
      keys: ["{shop:"],
      ledger: "write",
      accounts: ["shop:"],
    });
    const bank = unique("bank");
    const victim = unique("victim");
    const mine = `shop:${unique("till")}`;
    const theirs = `other:${unique("till")}`;
    const open = (token: string | null, id: string, body = "{}") =>
      token === null
        ? call(`/ledger/accounts/${id}`, { method: "PUT", body })
        : as(token, `/ledger/accounts/${id}`, { method: "PUT", body });
    expect(await status(open(null, bank, '{"kind":"system"}'))).toBe(201);
    expect(await status(open(null, victim))).toBe(201);
    expect(await status(open(null, theirs))).toBe(201);
    expect(await status(open(shop, mine))).toBe(201);
    const transfer = (
      token: string | null,
      from: string,
      to: string,
      amount = 100,
    ) => {
      const init = {
        method: "POST",
        // A client with account prefixes names its transfers under them.
        headers: { "idempotency-key": unique("shop:t") },
        body: JSON.stringify({ fromAccount: from, toAccount: to, amount }),
      };
      return token === null
        ? call("/ledger/transfers", init)
        : as(token, "/ledger/transfers", init);
    };
    expect(await status(transfer(null, bank, victim, 1_000))).toBe(201);
    expect(await status(transfer(null, bank, mine, 1_000))).toBe(201);

    // Out of scope: opening, reading, history, and debiting.
    for (const response of [
      open(shop, `other:${unique("new")}`),
      as(shop, `/ledger/accounts/${victim}`),
      as(shop, `/ledger/accounts/${victim}/entries`),
      transfer(shop, victim, mine, 1_000),
    ]) {
      const answered = await response;
      expect(answered.status).toBe(403);
      expect((await answered.json<ErrorBody>()).error).toBe("forbidden");
    }
    const victimAccount = await call(`/ledger/accounts/${victim}`);
    expect((await victimAccount.json<{ balance: number }>()).balance).toBe(
      1_000,
    );

    // In scope: its own accounts, and paying into any account.
    expect(await status(as(shop, `/ledger/accounts/${mine}`))).toBe(200);
    expect(await status(as(shop, `/ledger/accounts/${mine}/entries`))).toBe(
      200,
    );
    expect(await status(transfer(shop, mine, theirs))).toBe(201);
    const paid = await call(`/ledger/accounts/${theirs}`);
    expect((await paid.json<{ balance: number }>()).balance).toBe(100);
  });

  it("keeps a client with account prefixes to transfer ids under them", async () => {
    // Transfer ids are one namespace: before, a tenant could take an id
    // another would use, answering it 409, and learn that it was used
    // (found in review).
    const a = await scoped({ ledger: "write", accounts: ["ta:"] });
    const b = await scoped({ ledger: "write", accounts: ["tb:"] });
    const bank = unique("bank");
    const [a1, b1, b2] = [unique("ta:x"), unique("tb:x"), unique("tb:y")];
    expect(
      await status(
        call(`/ledger/accounts/${bank}`, {
          method: "PUT",
          body: '{"kind":"system"}',
        }),
      ),
    ).toBe(201);
    for (const [id, token] of [
      [a1, a],
      [b1, b],
      [b2, b],
    ] as const) {
      expect(
        await status(
          as(token, `/ledger/accounts/${id}`, { method: "PUT", body: "{}" }),
        ),
      ).toBe(201);
      expect(
        await status(
          call("/ledger/transfers", {
            method: "POST",
            headers: { "idempotency-key": unique("dep") },
            body: JSON.stringify({
              fromAccount: bank,
              toAccount: id,
              amount: 100,
            }),
          }),
        ),
      ).toBe(201);
    }
    const transfer = (token: string, id: string, from: string, to: string) =>
      as(token, "/ledger/transfers", {
        method: "POST",
        headers: { "idempotency-key": id },
        body: JSON.stringify({ fromAccount: from, toAccount: to, amount: 5 }),
      });
    const theirs = unique("tb:order");
    const squat = await transfer(a, theirs, a1, b1);
    expect(squat.status).toBe(403);
    expect((await squat.json<ErrorBody>()).error).toBe("forbidden");
    expect(await status(transfer(a, unique("order"), a1, b1))).toBe(403);
    expect(await status(transfer(b, theirs, b1, b2))).toBe(201);
    expect(await status(transfer(a, unique("ta:order"), a1, b1))).toBe(201);
  });

  it("gives clients with key prefixes idempotency keys of their own", async () => {
    // Idempotency records are kept per slot: before, two tenants writing
    // keys of one slot shared them (found in review).
    const a = await scoped({ keys: ["a/"] });
    const b = await scoped({ keys: ["b/"] });
    const tag = unique("tag");
    const [ka, kb] = [`a/{${tag}}k`, `b/{${tag}}k`];
    const put = (token: string, key: string, body: string, idem: string) =>
      as(token, `/kv/${encodeURIComponent(key)}`, {
        method: "PUT",
        body,
        headers: { "idempotency-key": idem, "content-type": "text/plain" },
      });
    const shared = unique("write");
    expect(await status(put(a, ka, "x", shared))).toBe(201);
    expect(await status(put(b, kb, "y", shared))).toBe(201);
    // A retry finds its own record.
    const again = await put(a, ka, "x", shared);
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    await again.body?.cancel();
    // So does one with a key as long as an id may be, stored by digest.
    const long = "k".repeat(120) + unique("").slice(0, 8);
    expect(await status(put(a, `${ka}2`, "z", long))).toBe(201);
    const longAgain = await put(a, `${ka}2`, "z", long);
    expect(longAgain.status).toBe(200);
    await longAgain.body?.cancel();
    // And transactions across slots.
    const commit = (token: string, key: string, idem: string) =>
      as(token, "/transactions/commit", {
        method: "POST",
        headers: { "idempotency-key": idem },
        body: JSON.stringify({
          writes: [
            { key, value: "1" },
            { key: `${key.slice(0, 2)}{${unique("other")}}k`, value: "2" },
          ],
        }),
      });
    const txn = unique("txn");
    expect(await status(commit(a, ka, txn))).toBe(200);
    expect(await status(commit(b, kb, txn))).toBe(200);
  });

  it("refuses account prefixes that do not end in a separator", async () => {
    for (const accounts of [["shop"], ["a:", "b"]]) {
      const response = await callJson("POST", "/admin/clients", {
        name: unique("sep").toLowerCase().slice(0, 32),
        scope: { ledger: "write", accounts },
      });
      expect(response.status, JSON.stringify(accounts)).toBe(400);
      await response.body?.cancel();
    }
  });

  it("creates and lists a client whose scope is too long for KV metadata", async () => {
    // KV metadata holds at most 1024 bytes: a long but valid scope made
    // creating the client answer 500 (found in review).
    const keys = Array.from(
      { length: 20 },
      (_, i) => `tenant-prefix-number-${i}-abcdefghijklmnopqrstuvwxyz/`,
    );
    const name = unique("long").toLowerCase().slice(0, 32);
    const created = await callJson("POST", "/admin/clients", {
      name,
      scope: { keys, ledger: "read" },
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const { token } = await created.json<{ token: string }>();
    expect(
      await status(as(token, `/kv/${encodeURIComponent(keys[3] + "x")}`)),
    ).toBe(404);
    const listed = await (
      await call("/admin/clients")
    ).json<{ clients: { name: string; scope: unknown }[] }>();
    expect(listed.clients.find((c) => c.name === name)?.scope).toEqual({
      keys,
      ledger: "read",
      accounts: null,
      readOnly: false,
    });
  });

  it("creates and lists a client with the largest scope there is", async () => {
    // POST /admin/clients read its body with the default limit of 4 KiB,
    // far below the largest scope validateScope accepts (found in review).
    // Control characters are what JSON.stringify writes longest (\u0001).
    const keys = Array.from(
      { length: MAX_SCOPE_PREFIXES },
      (_, i) => String.fromCharCode(1 + i) + "\u0001".repeat(MAX_KEY_BYTES - 1),
    );
    const accounts = Array.from(
      { length: MAX_SCOPE_PREFIXES },
      (_, i) => `${String(i).padStart(2, "0")}${"a".repeat(MAX_ID_BYTES - 3)}:`,
    );
    const name = `max-${unique("scope").toLowerCase()}`.slice(0, 32);
    const body = JSON.stringify({
      name,
      scope: { keys, ledger: "system", accounts },
      // The longest policy too: as many approval account prefixes as a
      // scope has, and the largest figures.
      policy: {
        approval: {
          transferOverMinor: 1_000_000_000_000,
          accounts,
          ttlSeconds: 604_800,
        },
        budget: {
          transferMinorPerDay: Number.MAX_SAFE_INTEGER,
          writesPerHour: Number.MAX_SAFE_INTEGER,
        },
        delegation: true,
        // As many change set prefixes as a scope has key prefixes.
        requireChangesets: { prefixes: keys },
      },
    });
    expect(body.length).toBeGreaterThan(60_000);
    expect(body.length).toBeLessThanOrEqual(MAX_CREATE_CLIENT_BODY_BYTES);
    expect(MAX_CREATE_CLIENT_BODY_BYTES, "as docs/api.md says").toBe(154_588);
    const created = await call("/admin/clients", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(created.status, await created.clone().text()).toBe(201);
    await created.body?.cancel();
    const listed = await (
      await call("/admin/clients")
    ).json<{ clients: { name: string; scope: unknown }[] }>();
    expect(listed.clients.find((c) => c.name === name)?.scope).toEqual({
      keys,
      ledger: "system",
      accounts,
      readOnly: false,
    });
    // One byte more of scope is refused as invalid, not as too large.
    const tooLong = await callJson("POST", "/admin/clients", {
      name: `max-${unique("over").toLowerCase()}`.slice(0, 32),
      scope: { keys: [...keys.slice(1), `${keys[0]}\u0001`] },
    });
    expect(tooLong.status).toBe(400);
    await tooLong.body?.cancel();
  });

  it("treats a record from before account scopes as every account", async () => {
    const name = unique("legacy").toLowerCase().slice(0, 32);
    const secret = btoa(
      String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
    )
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
    const legacyToken = `sdb_${name}_${secret}`;
    await env.CONFIG.put(
      `client:${name}`,
      JSON.stringify({
        hash: await sha256Hex(legacyToken),
        createdAt: 1,
        scope: { keys: null, ledger: "write" },
      }),
    );
    const request = new Request("https://stratadb.test/", {
      headers: { authorization: `Bearer ${legacyToken}` },
    });
    expect(await requireBearerToken(request, env, "api", "r")).toMatchObject({
      client: name,
      scope: { keys: null, ledger: "write", accounts: null },
    });
  });

  it("sends a transfer's Server-Timing to API_TOKEN only", async () => {
    const client = await scoped({ ledger: "write" });
    const bank = unique("bank");
    const from = unique("from");
    const to = unique("to");
    for (const [id, body] of [
      [bank, '{"kind":"system"}'],
      [from, "{}"],
      [to, "{}"],
    ] as const) {
      expect(
        await status(call(`/ledger/accounts/${id}`, { method: "PUT", body })),
      ).toBe(201);
    }
    const init = (fromAccount: string, toAccount: string) => ({
      method: "POST",
      headers: { "idempotency-key": unique("t") },
      body: JSON.stringify({ fromAccount, toAccount, amount: 10 }),
    });
    const shared = await call("/ledger/transfers", init(bank, from));
    expect(shared.status).toBe(201);
    expect(shared.headers.get("server-timing")).toMatch(/^transfer;/);
    await shared.body?.cancel();
    const scopedTransfer = await as(
      client,
      "/ledger/transfers",
      init(from, to),
    );
    expect(scopedTransfer.status).toBe(201);
    expect(scopedTransfer.headers.get("server-timing")).toBeNull();
    await scopedTransfer.body?.cancel();
  });

  it("lets a client without account prefixes use every account", async () => {
    const plain = await scoped({ ledger: "write" });
    const id = unique("any");
    expect(
      await status(
        as(plain, `/ledger/accounts/${id}`, { method: "PUT", body: "{}" }),
      ),
    ).toBe(201);
    expect(await status(as(plain, `/ledger/accounts/${id}`))).toBe(200);
  });

  it("validates a scope and lists it", async () => {
    for (const scope of [
      "all",
      { keys: [] },
      { keys: [""] },
      // A lone surrogate (no key could be addressed under it), or longer
      // than a key.
      { keys: ["{a}:\ud800"] },
      { keys: ["k".repeat(1025)] },
      { ledger: "everything" },
      { keys: null, extra: true },
      { accounts: [] },
      { accounts: [""] },
      { accounts: ["has/slash"] },
      { accounts: "shop:" },
      { readOnly: "yes" },
      { readOnly: 1 },
    ]) {
      const response = await callJson("POST", "/admin/clients", {
        name: unique("bad").toLowerCase().slice(0, 32),
        scope,
      });
      expect(response.status, JSON.stringify(scope)).toBe(400);
      await response.body?.cancel();
    }
    const name = unique("listed").toLowerCase().slice(0, 32);
    const created = await callJson("POST", "/admin/clients", {
      name,
      scope: { keys: ["{a}:"], ledger: "read", accounts: ["a:"] },
    });
    expect(created.status).toBe(201);
    await created.body?.cancel();
    const listed = await (
      await call("/admin/clients")
    ).json<{
      clients: { name: string; scope: unknown }[];
    }>();
    expect(listed.clients.find((c) => c.name === name)?.scope).toEqual({
      keys: ["{a}:"],
      ledger: "read",
      accounts: ["a:"],
      readOnly: false,
    });
  });
});

describe("read-only clients", () => {
  async function readOnlyClient(): Promise<string> {
    const name = unique("reader").toLowerCase().slice(0, 32);
    const response = await callJson("POST", "/admin/clients", {
      name,
      scope: { keys: null, ledger: "write", accounts: null, readOnly: true },
    });
    expect(response.status, await response.clone().text()).toBe(201);
    const created = await response.json<{
      token: string;
      scope: { readOnly: boolean };
    }>();
    expect(created.scope.readOnly).toBe(true);
    return created.token;
  }

  function as(
    token: string,
    path: string,
    init: Omit<RequestInit, "headers"> & {
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    return callAnonymous(path, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...init.headers,
      },
    });
  }

  it("reads, on every read route", async () => {
    const token = await readOnlyClient();
    const tag = unique("ro");
    const key = `{${tag}}:k`;
    const account = unique("ro-acct");
    expect(
      (
        await call(`/kv/${encodeURIComponent(key)}`, {
          method: "PUT",
          body: "v",
        })
      ).status,
    ).toBe(201);
    expect(
      (await call(`/ledger/accounts/${account}`, { method: "PUT", body: "{}" }))
        .status,
    ).toBe(201);
    for (const [path, init] of [
      [`/kv/${encodeURIComponent(key)}`, {}],
      [`/kv/${encodeURIComponent(key)}`, { method: "HEAD" }],
      [`/kv?prefix=${encodeURIComponent(`{${tag}}:`)}`, {}],
      ["/batch/get", { method: "POST", body: JSON.stringify({ keys: [key] }) }],
      [
        "/transactions/read",
        { method: "POST", body: JSON.stringify({ keys: [key] }) },
      ],
      [`/ledger/accounts/${account}`, {}],
      [`/ledger/accounts/${account}/entries`, {}],
      ["/whoami", {}],
      ["/", {}],
    ] as const) {
      const response = await as(token, path, init);
      expect(response.status, `${init.method ?? "GET"} ${path}`).toBe(200);
      await response.body?.cancel();
    }
  });

  it("refuses every write with 403 forbidden, and writes nothing", async () => {
    const token = await readOnlyClient();
    const key = unique("ro/w");
    const account = unique("ro-new");
    for (const [path, init] of [
      [`/kv/${encodeURIComponent(key)}`, { method: "PUT", body: "x" }],
      [`/kv/${encodeURIComponent(key)}`, { method: "DELETE" }],
      [
        "/transactions/commit",
        {
          method: "POST",
          headers: { "idempotency-key": unique("txn") },
          body: JSON.stringify({ writes: [{ key, value: "x" }] }),
        },
      ],
      [`/ledger/accounts/${account}`, { method: "PUT", body: "{}" }],
      [
        "/ledger/transfers",
        {
          method: "POST",
          headers: { "idempotency-key": unique("t") },
          body: JSON.stringify({ fromAccount: "a", toAccount: "b", amount: 1 }),
        },
      ],
      // Not a route at all: refused before routing, like any write.
      ["/nowhere", { method: "POST", body: "{}" }],
      ["/kv", { method: "PATCH", body: "{}" }],
    ] as const) {
      const response = await as(token, path, init);
      expect(response.status, `${init.method} ${path}`).toBe(403);
      const body = await response.json<ErrorBody>();
      expect(body.error).toBe("forbidden");
      expect(body.retryable).toBe(false);
      expect(body.hint).toContain("/whoami");
    }
    const read = await call(`/kv/${encodeURIComponent(key)}`);
    expect(read.status).toBe(404);
    await read.body?.cancel();
    const opened = await call(`/ledger/accounts/${account}`);
    expect(opened.status).toBe(404);
    await opened.body?.cancel();
  });

  it("is refused as a client, not as maintenance, while both apply", async () => {
    const token = await readOnlyClient();
    const config = await callJson("PUT", "/admin/config", {
      cacheEnabled: true,
      maxStaleSeconds: 30,
      readOnly: true,
      rateLimitEnabled: true,
    });
    expect(config.status).toBe(200);
    await config.body?.cancel();
    try {
      const response = await as(token, `/kv/${unique("ro")}`, {
        method: "PUT",
        body: "x",
      });
      expect(response.status).toBe(403);
      await response.body?.cancel();
    } finally {
      const off = await callJson("PUT", "/admin/config", {
        cacheEnabled: true,
        maxStaleSeconds: 30,
        readOnly: false,
        rateLimitEnabled: true,
      });
      await off.body?.cancel();
    }
  });

  it("treats a record from before read-only clients as read-write", async () => {
    const name = unique("legacy-rw").toLowerCase().slice(0, 32);
    const secret = btoa(
      String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
    )
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
    const legacyToken = `sdb_${name}_${secret}`;
    await env.CONFIG.put(
      `client:${name}`,
      JSON.stringify({
        hash: await sha256Hex(legacyToken),
        createdAt: 1,
        scope: { keys: null, ledger: "write", accounts: null },
      }),
    );
    const response = await as(legacyToken, `/kv/${unique("legacy")}`, {
      method: "PUT",
      body: "x",
    });
    expect(response.status).toBe(201);
    await response.body?.cancel();
  });

  it("does not make the admin token read-only, so a read-only client is revoked", async () => {
    const name = unique("revoked").toLowerCase().slice(0, 32);
    const created = await callJson("POST", "/admin/clients", {
      name,
      scope: { readOnly: true },
    });
    expect(created.status).toBe(201);
    const { token } = await created.json<{ token: string }>();
    const deleted = await call(`/admin/clients/${name}`, { method: "DELETE" });
    expect(deleted.status).toBeLessThan(300);
    await deleted.body?.cancel();
    clearClientCache();
    const refused = await as(token, "/whoami");
    expect(refused.status).toBe(401);
    await refused.body?.cancel();
  });
});
