/**
 * The operator console (src/routes/console.ts; THREAT-MODEL.md, S20):
 * served only when ADMIN_CONSOLE is "on", before authentication but after
 * the rate limit, with exactly its security headers; the CSP's hashes are
 * those of the page's one script and one style; the page loads nothing
 * from anywhere else; and the admin route it added, GET
 * /admin/clients/<name>, answers the admin token only.
 */

import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import {
  CONSOLE_CSP,
  CONSOLE_HEADERS,
  CONSOLE_PATH,
} from "../../src/routes/console";
import {
  CONSOLE_HTML,
  CONSOLE_SCRIPT_SHA256,
  CONSOLE_STYLE_SHA256,
} from "../../src/routes/console-page";
import { clearConfigCache, DEFAULT_CONFIG } from "../../src/core/config";
import { measure } from "../support/cost";
import { OTHER_CLIENT_ID } from "../support/client-records";
import { call, callAnonymous, unique } from "../support/helpers";
import { startEarlyInWindow } from "../support/clock";

const ORIGIN = "https://stratadb.test";

/** Sends a request to the Worker with ADMIN_CONSOLE set as given. */
function fetchWith(
  console: string | undefined,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const bindings = { ...env, ADMIN_CONSOLE: console } as Cloudflare.Env;
  return worker.fetch(
    new Request(`${ORIGIN}${path}`, init) as Parameters<typeof worker.fetch>[0],
    bindings,
    createExecutionContext(),
  );
}

async function sha256Source(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return `sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}`;
}

/** The text between the page's one opening and closing `tag`. */
function only(tag: "script" | "style"): string {
  const opening = new RegExp(`<${tag}[\\s>]`, "g");
  expect(CONSOLE_HTML.match(opening)?.length).toBe(1);
  const start = CONSOLE_HTML.indexOf(`<${tag}>`) + tag.length + 2;
  const end = CONSOLE_HTML.indexOf(`</${tag}>`);
  expect(start).toBeGreaterThan(tag.length + 1);
  return CONSOLE_HTML.slice(start, end);
}

describe("off (the default)", () => {
  it("is routed like any path: 401 without a token, 404 with the admin token", async () => {
    expect(env.ADMIN_CONSOLE).toBeUndefined();
    const anonymous = await callAnonymous(CONSOLE_PATH);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("content-type")).toContain("application/json");
    const admin = await call(CONSOLE_PATH);
    expect(admin.status).toBe(404);
    expect(((await admin.json()) as { error: string }).error).toBe("not_found");
    expect(admin.headers.get("content-security-policy")).toBeNull();
  });

  it.each(["off", "true", "ON", ""])(
    "is off for ADMIN_CONSOLE=%j",
    async (value) => {
      const response = await fetchWith(value, CONSOLE_PATH, {
        headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
      });
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("<html");
    },
  );

  it("costs nothing more than any unknown path", async () => {
    const cost = await measure(
      () =>
        new Request(`${ORIGIN}${CONSOLE_PATH}`, {
          headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
        }),
      async (response) => {
        expect(response.status).toBe(404);
      },
    );
    // At most the runtime configuration, which every request reads.
    expect(Object.keys(cost).filter((name) => name !== "kv get")).toEqual([]);
  });
});

describe("on", () => {
  it("serves the page without a token, with exactly its headers", async () => {
    const response = await fetchWith("on", CONSOLE_PATH);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(CONSOLE_HTML);
    const headers = Object.fromEntries(response.headers);
    // What src/index.ts adds to every response.
    delete headers["x-request-id"];
    delete headers["traceparent"];
    expect(headers).toEqual(CONSOLE_HEADERS);
    expect(CONSOLE_HEADERS).toEqual({
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": CONSOLE_CSP,
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      "cross-origin-opener-policy": "same-origin",
    });
    expect(headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("has a strict CSP", () => {
    expect(CONSOLE_CSP.split("; ")).toEqual([
      "default-src 'none'",
      `script-src '${CONSOLE_SCRIPT_SHA256}'`,
      `style-src '${CONSOLE_STYLE_SHA256}'`,
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "require-trusted-types-for 'script'",
      "trusted-types 'none'",
    ]);
    expect(CONSOLE_CSP).not.toContain("unsafe");
  });

  it("allows exactly the page's one script and one style, by hash", async () => {
    expect(await sha256Source(only("script"))).toBe(CONSOLE_SCRIPT_SHA256);
    expect(await sha256Source(only("style"))).toBe(CONSOLE_STYLE_SHA256);
  });

  it("loads nothing from elsewhere and has no inline handler", () => {
    expect(CONSOLE_HTML).not.toMatch(/https?:\/\//);
    expect(CONSOLE_HTML).not.toMatch(/\son[a-z]+\s*=/i);
    expect(CONSOLE_HTML).not.toMatch(/<(link|img|iframe|form|object|embed)/i);
    expect(CONSOLE_HTML).not.toMatch(/\bsrc\s*=/i);
    for (const sink of [
      "innerHTML",
      "outerHTML",
      "insertAdjacentHTML",
      "document.write",
      "localStorage",
      "sessionStorage",
      "document.cookie",
      "indexedDB",
      "eval(",
    ]) {
      expect(CONSOLE_HTML).not.toContain(sink);
    }
  });

  it("answers HEAD; any other method goes through authentication", async () => {
    const head = await fetchWith("on", CONSOLE_PATH, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-security-policy")).toBe(CONSOLE_CSP);
    const post = await fetchWith("on", CONSOLE_PATH, { method: "POST" });
    expect(post.status).toBe(401);
  });

  it("serves only the exact path; the rest of /admin still needs the admin token", async () => {
    for (const path of [
      `${CONSOLE_PATH}/`,
      `${CONSOLE_PATH}/x`,
      "/admin/Console",
      "/admin/console.html",
      "/admin/clients",
    ]) {
      expect((await fetchWith("on", path)).status, path).toBe(401);
    }
    const data = await fetchWith("on", "/admin/clients", {
      headers: { authorization: `Bearer ${env.API_TOKEN}` },
    });
    expect(data.status).toBe(401);
  });

  it("is rate limited per address, before anything else", async () => {
    // An address of its own: whoami.test.ts counts 203.0.113.77.
    const address = "203.0.113.78";
    let limited: Response | null = null;
    // RATE_LIMITER keeps its production limit of 600 a minute, counted in
    // fixed windows from the epoch: a burst that crossed a window's end
    // would start counting again and never see a 429 (review: it failed
    // so under the full suite's load). Start it early in a window.
    await startEarlyInWindow(60_000, 15_000);
    for (let i = 0; i < 700 && limited === null; i++) {
      // semguard: -typescript/no-await-in-loop -- one request after another, until the limit answers
      const response = await fetchWith("on", CONSOLE_PATH, {
        headers: { "cf-connecting-ip": address },
      });
      if (response.status === 429) {
        limited = response;
      } else {
        expect(response.status).toBe(200);
        await response.body?.cancel();
      }
    }
    expect(limited?.status).toBe(429);
  });

  it("reaches no object, KV namespace, bucket or cache", async () => {
    const cost = await measure(
      () => new Request(`${ORIGIN}${CONSOLE_PATH}`),
      async (response) => {
        expect(response.status).toBe(200);
        await response.body?.cancel();
      },
      { ADMIN_CONSOLE: "on" },
    );
    expect(Object.keys(cost).filter((name) => name !== "kv get")).toEqual([]);
  });
});

describe("GET /admin/clients/<name>", () => {
  async function createClient(
    policy: Record<string, unknown>,
  ): Promise<{ name: string; token: string }> {
    const name = unique("console");
    const response = await call("/admin/clients", {
      method: "POST",
      body: JSON.stringify({ name, policy }),
    });
    expect(response.status).toBe(201);
    return {
      name,
      token: ((await response.json()) as { token: string }).token,
    };
  }

  it("answers the client, its suspension, budgets and minted tokens, never a token", async () => {
    const client = await createClient({
      budget: { writesPerHour: 10 },
      delegation: true,
    });
    const minted = await fetchWith(undefined, "/tokens", {
      method: "POST",
      headers: { authorization: `Bearer ${client.token}` },
      body: JSON.stringify({ label: "worker one", ttlSeconds: 600 }),
    });
    expect(minted.status).toBe(201);
    const child = (await minted.json()) as { id: string; token: string };
    await call(`/admin/clients/${client.name}/suspend`, {
      method: "POST",
      body: JSON.stringify({ reason: "<script>x</script>", scope: "writes" }),
    });
    const response = await call(`/admin/clients/${client.name}`);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(client.token);
    expect(text).not.toContain(child.token);
    const body = JSON.parse(text) as {
      client: { name: string; policy: { budget: unknown } };
      suspension: { scope: string; reason: string } | null;
      budget: { write: { limit: number; used: number } } | null;
      tokens: { id: string; label: string }[];
    };
    expect(body.client.name).toBe(client.name);
    expect(body.suspension).toMatchObject({
      scope: "writes",
      reason: "<script>x</script>",
    });
    expect(body.budget?.write.limit).toBe(10);
    expect(body.tokens.map((token) => token.id)).toEqual([child.id]);
    expect(body.tokens[0]).not.toHaveProperty("token");
    expect(body.tokens[0]).not.toHaveProperty("hash");
  });

  it("is 404 for a name with no client, and refuses a data token", async () => {
    expect((await call(`/admin/clients/${unique("none")}`)).status).toBe(404);
    const client = await createClient({});
    const refused = await fetchWith(
      undefined,
      `/admin/clients/${client.name}`,
      {
        headers: { authorization: `Bearer ${client.token}` },
      },
    );
    expect(refused.status).toBe(401);
    const api = await fetchWith(undefined, `/admin/clients/${client.name}`, {
      headers: { authorization: `Bearer ${env.API_TOKEN}` },
    });
    expect(api.status).toBe(401);
  });
});

describe("GET /admin/clients/<name>: minted tokens", () => {
  it("lists only tokens minted under the client as it is now", async () => {
    const name = unique("console");
    const created = await call("/admin/clients", {
      method: "POST",
      body: JSON.stringify({ name, policy: { delegation: true } }),
    });
    const { token } = (await created.json()) as { token: string };
    const mint = async (): Promise<string> => {
      const response = await fetchWith(undefined, "/tokens", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ label: "worker", ttlSeconds: 600 }),
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { id: string }).id;
    };
    const kept = await mint();
    const leftover = await mint();
    const legacy = await mint();
    // As if an earlier client of the name, created in the same
    // millisecond, had minted them and their revocation had not finished:
    // one minted since the metadata kept the parent's id, one minted
    // before (its record read).
    for (const [id, inMetadata] of [
      [leftover, true],
      [legacy, false],
    ] as const) {
      const key = `token:${name}:${id}`;
      // semguard: -typescript/no-await-in-loop -- two tokens, one after the other
      const stored = await env.CONFIG.getWithMetadata<
        { parentCreatedAt: number; parentClientId: string },
        { parentCreatedAt?: number; parentClientId?: string }
      >(key, "json");
      expect(stored.value).not.toBeNull();
      const {
        parentCreatedAt: _time,
        parentClientId: _id,
        ...metadata
      } = stored.metadata ?? {};
      // semguard: -typescript/no-await-in-loop -- two tokens, one after the other
      await env.CONFIG.put(
        key,
        JSON.stringify({ ...stored.value, parentClientId: OTHER_CLIENT_ID }),
        {
          metadata: inMetadata
            ? {
                ...metadata,
                parentCreatedAt: stored.value?.parentCreatedAt,
                parentClientId: OTHER_CLIENT_ID,
              }
            : metadata,
        },
      );
    }
    const response = await call(`/admin/clients/${name}`);
    const body = (await response.json()) as { tokens: { id: string }[] };
    expect(body.tokens.map((one) => one.id)).toEqual([kept]);
  });
});

describe("PATCH /admin/config", () => {
  const STORED = {
    cacheEnabled: false,
    maxStaleSeconds: 12,
    readOnly: false,
    rateLimitEnabled: true,
    orphanSweepEnabled: false,
    oauthEnabled: false,
  };

  async function reset(): Promise<void> {
    await env.CONFIG.delete("config");
    clearConfigCache();
  }

  it("changes only the fields given, on the stored configuration", async () => {
    try {
      await env.CONFIG.put("config", JSON.stringify(STORED));
      // This isolate's copy is something else: never what is patched.
      clearConfigCache();
      const response = await call("/admin/config", {
        method: "PATCH",
        body: JSON.stringify({ readOnly: true }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ...STORED, readOnly: true });
      expect(await env.CONFIG.get("config", "json")).toEqual({
        ...STORED,
        readOnly: true,
      });
      // Turning it off again is not refused by read-only mode itself.
      const off = await call("/admin/config", {
        method: "PATCH",
        body: JSON.stringify({ readOnly: false }),
      });
      expect(await off.json()).toEqual(STORED);
    } finally {
      await reset();
    }
  });

  it("starts from the defaults when nothing is stored", async () => {
    try {
      await reset();
      const response = await call("/admin/config", {
        method: "PATCH",
        body: JSON.stringify({ maxStaleSeconds: 5 }),
      });
      expect(await response.json()).toEqual({
        ...DEFAULT_CONFIG,
        maxStaleSeconds: 5,
      });
    } finally {
      await reset();
    }
  });

  it.each([
    ["not JSON", "{not json"],
    ["not an object", "[1]"],
    ["an invalid field", JSON.stringify({ ...STORED, maxStaleSeconds: -1 })],
  ])(
    "fails closed when the stored configuration is %s, writing nothing",
    async (_label, raw) => {
      try {
        await env.CONFIG.put("config", raw);
        clearConfigCache();
        const response = await call("/admin/config", {
          method: "PATCH",
          body: JSON.stringify({ readOnly: true }),
        });
        expect(response.status).toBe(503);
        const body = (await response.json()) as {
          error: string;
          reason: string;
          retryable: boolean;
        };
        expect(body.error).toBe("misconfigured");
        expect(body.retryable).toBe(false);
        expect(body.reason).toBe(
          "the stored configuration is invalid; nothing was changed: replace it whole with PUT /admin/config",
        );
        expect(await env.CONFIG.get("config")).toBe(raw);
      } finally {
        await reset();
      }
    },
  );

  it("refuses an unknown field, an empty patch and an invalid value", async () => {
    try {
      await env.CONFIG.put("config", JSON.stringify(STORED));
      for (const patch of [{}, { nope: true }, { readOnly: "yes" }]) {
        const response = await call("/admin/config", {
          method: "PATCH",
          body: JSON.stringify(patch),
        });
        expect(response.status, JSON.stringify(patch)).toBe(400);
      }
      expect(await env.CONFIG.get("config", "json")).toEqual(STORED);
    } finally {
      await reset();
    }
  });

  it("refuses data tokens", async () => {
    const response = await fetchWith(undefined, "/admin/config", {
      method: "PATCH",
      headers: { authorization: `Bearer ${env.API_TOKEN}` },
      body: JSON.stringify({ readOnly: true }),
    });
    expect(response.status).toBe(401);
    expect(await env.CONFIG.get("config")).toBeNull();
  });
});
