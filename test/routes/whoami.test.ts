/**
 * GET /whoami: what the calling credential may do (src/routes/whoami.ts).
 * Its OIDC case is in test/worker/oidc.test.ts, beside the other OIDC
 * tests, which share one set of bindings.
 */
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import worker from "../../src/index";
import apiDoc from "../../docs/api.md?raw";
import { DEFAULT_CONFIG, type RuntimeConfig } from "../../src/core/config";
import {
  MAX_BATCH_KEYS,
  MAX_ID_BYTES,
  MAX_KEY_BYTES,
  MAX_VALUE_BYTES,
} from "../../src/core/validation";
import { LIMITS } from "../../src/routes/whoami";
import { SERVER_FEATURES, SERVER_VERSION } from "../../src/core/version";
import { clearThrottled } from "../../src/worker/rate-limit";
import {
  call,
  callAnonymous,
  callJson,
  unique,
  type ErrorBody,
} from "../support/helpers";

type WorkerRequest = Parameters<typeof worker.fetch>[0];

interface WhoamiBody {
  client: string;
  auth: string;
  scope: {
    keys: string[] | null;
    ledger: string;
    accounts: string[] | null;
    readOnly: boolean;
  };
  limits: Record<string, number>;
  readOnly: boolean;
}

async function createClient(scope?: unknown): Promise<{
  name: string;
  token: string;
}> {
  const name = unique("who").toLowerCase().slice(0, 32);
  const response = await callJson("POST", "/admin/clients", { name, scope });
  expect(response.status, await response.clone().text()).toBe(201);
  return { name, token: (await response.json<{ token: string }>()).token };
}

function whoamiWith(token: string, init: RequestInit = {}): Promise<Response> {
  return callAnonymous("/whoami", {
    ...init,
    headers: { authorization: `Bearer ${token}` },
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

afterEach(async () => {
  await setConfig({});
  clearThrottled();
});

describe("GET /whoami", () => {
  it("describes the shared API token", async () => {
    const response = await call("/whoami");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json<WhoamiBody>()).toEqual({
      client: "default",
      auth: "api-token",
      scope: { keys: null, ledger: "system", accounts: null, readOnly: false },
      policy: {
        approval: null,
        budget: null,
        delegation: false,
        requireChangesets: null,
        exactSuspension: false,
      },
      budget: { client: null, token: null },
      delegatedFrom: null,
      token: null,
      expiresAt: null,
      limits: LIMITS,
      readOnly: false,
      suspended: null,
      serverVersion: SERVER_VERSION,
      features: [...SERVER_FEATURES],
    });
  });

  it("describes a client token with its scope, and never its token", async () => {
    const scope = {
      keys: ["{agent}:", "agent/"],
      ledger: "read",
      accounts: ["agent:"],
      readOnly: true,
    };
    const { name, token } = await createClient(scope);
    const response = await whoamiWith(token);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(token);
    expect(text).not.toContain(token.slice(-43));
    expect(JSON.parse(text)).toEqual({
      client: name,
      auth: "client-token",
      scope,
      policy: {
        approval: null,
        budget: null,
        delegation: false,
        requireChangesets: null,
        exactSuspension: false,
      },
      budget: { client: null, token: null },
      delegatedFrom: null,
      token: null,
      expiresAt: null,
      limits: LIMITS,
      readOnly: false,
      suspended: null,
      serverVersion: SERVER_VERSION,
      features: [...SERVER_FEATURES],
    });
  });

  it("describes an unscoped client as read-write with ledger write", async () => {
    const { name, token } = await createClient();
    const body = await (await whoamiWith(token)).json<WhoamiBody>();
    expect(body).toMatchObject({
      client: name,
      auth: "client-token",
      scope: { keys: null, ledger: "write", accounts: null, readOnly: false },
    });
  });

  it("reads the limits from where they are defined", async () => {
    const body = await (await call("/whoami")).json<WhoamiBody>();
    expect(body.limits).toMatchObject({
      maxKeyBytes: MAX_KEY_BYTES,
      maxValueBytes: MAX_VALUE_BYTES,
      maxBatchKeys: MAX_BATCH_KEYS,
      maxIdBytes: MAX_ID_BYTES,
    });
    for (const [name, value] of Object.entries(body.limits)) {
      expect(Number.isSafeInteger(value), name).toBe(true);
      expect(value, name).toBeGreaterThan(0);
    }
  });

  it("is documented with the limits it answers", () => {
    const section = apiDoc.slice(apiDoc.indexOf("### Who am I"));
    const example = /```json\n([\s\S]*?)\n```/.exec(section)?.[1];
    expect(example).toBeDefined();
    const documented: WhoamiBody = JSON.parse(example ?? "{}");
    expect(documented.limits).toEqual(LIMITS);
    expect(new Set(Object.keys(documented))).toEqual(
      new Set([
        "auth",
        "budget",
        "client",
        "delegatedFrom",
        "expiresAt",
        "features",
        "limits",
        "policy",
        "readOnly",
        "scope",
        "serverVersion",
        "suspended",
        "token",
      ]),
    );
  });

  it("says when the deployment is in read-only mode", async () => {
    await setConfig({ readOnly: true });
    const body = await (await call("/whoami")).json<WhoamiBody>();
    expect(body.readOnly).toBe(true);
    expect(body.scope.readOnly).toBe(false);
  });

  it("refuses the admin token, which opens only /admin", async () => {
    const response = await whoamiWith(env.ADMIN_TOKEN);
    expect(response.status).toBe(401);
    expect((await response.json<ErrorBody>()).error).toBe("unauthorized");
  });

  it("refuses a request without a token, or with a wrong one", async () => {
    const anonymous = await callAnonymous("/whoami");
    expect(anonymous.status).toBe(401);
    await anonymous.body?.cancel();
    const wrong = await whoamiWith("sdb_nobody_" + "a".repeat(43));
    expect(wrong.status).toBe(401);
    await wrong.body?.cancel();
  });

  it("answers HEAD, and only GET and HEAD", async () => {
    const head = await call("/whoami", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const post = await call("/whoami", { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
    await post.body?.cancel();
    const extra = await call("/whoami/extra");
    expect(extra.status).toBe(404);
    await extra.body?.cancel();
  });

  it("is rate limited per client, like every other route", async () => {
    const { name, token } = await createClient();
    const keys: string[] = [];
    const RATE_LIMITER: RateLimit = {
      limit: ({ key }: { key: string }) => {
        keys.push(key);
        return Promise.resolve({ success: false });
      },
    };
    const request: WorkerRequest = new Request("https://stratadb.test/whoami", {
      headers: {
        authorization: `Bearer ${token}`,
        "cf-connecting-ip": "203.0.113.77",
      },
    });
    const response = await worker.fetch(
      request,
      { ...env, RATE_LIMITER },
      createExecutionContext(),
    );
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("1");
    const body = await response.json<ErrorBody>();
    expect(body).toMatchObject({ error: "rate_limited", retryable: true });
    expect(keys).toEqual([`client:${name}`]);
  });
});
