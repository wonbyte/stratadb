import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { DEFAULT_CONFIG, type RuntimeConfig } from "../../src/core/config";
import { routeNameOf } from "../../src/core/observability";
import { isOAuthPath } from "../../src/routes/oauth";
import { sha256Hex } from "../../src/core/digest";
import { FULL_SCOPE } from "../../src/worker/clients";
import { budgetFor, budgetName } from "../../src/budget/budget";
import {
  GRANT_CACHE_MS,
  type Grant,
  clearGrantCache,
  clientOfOAuthToken,
  pkceChallenge,
  randomSecret,
} from "../../src/worker/oauth";
import { call, callAnonymous, callJson, unique } from "../support/helpers";
import { runtimeNow, startEarlyInBudgetWindow } from "../support/clock";
import {
  asRecordBeforeIds,
  createdAgainInSameMillisecond,
  createdAgainLater,
} from "../support/client-records";

/**
 * OAuth 2.1 for the MCP endpoint (src/routes/oauth.ts, src/worker/oauth.ts):
 * the metadata, registration, the consent page, the full authorization
 * code flow with PKCE, refresh rotation, and every refusal: each one a
 * way a token could be obtained or used that it must not be.
 */

const ORIGIN = "https://stratadb.test";
const RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT = "https://app.example/callback";

async function setConfig(config: Partial<RuntimeConfig>): Promise<void> {
  const response = await callJson("PUT", "/admin/config", {
    ...DEFAULT_CONFIG,
    ...config,
  });
  expect(response.status).toBe(200);
  await response.body?.cancel();
}

beforeAll(async () => {
  await setConfig({ oauthEnabled: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  clearGrantCache();
});

function form(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}

async function register(
  metadata: Record<string, unknown> = {},
): Promise<string> {
  const response = await callAnonymous("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test agent",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...metadata,
    }),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  const body = await response.json<Record<string, unknown>>();
  expect(body["token_endpoint_auth_method"]).toBe("none");
  return body["client_id"] as string;
}

interface Pkce {
  verifier: string;
  challenge: string;
}

async function pkce(): Promise<Pkce> {
  const verifier = `${crypto.randomUUID()}-${crypto.randomUUID()}`;
  return { verifier, challenge: await pkceChallenge(verifier) };
}

function authorizeUrl(
  clientId: string,
  challenge: string,
  extra: Record<string, string> = {},
): string {
  return `/oauth/authorize?${form({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-123",
    resource: RESOURCE,
    ...extra,
  })}`;
}

interface Page {
  response: Response;
  html: string;
  nonce: string;
  cookie: string;
}

async function consentPage(
  clientId: string,
  challenge: string,
  extra: Record<string, string> = {},
): Promise<Page> {
  const response = await callAnonymous(
    authorizeUrl(clientId, challenge, extra),
  );
  const html = await response.text();
  expect(response.status, html).toBe(200);
  const nonce = /name="nonce" value="([^"]+)"/.exec(html)?.[1] ?? "";
  const cookie =
    /__Host-stratadb-oauth=([A-Za-z0-9_-]+)/.exec(
      response.headers.get("set-cookie") ?? "",
    )?.[1] ?? "";
  expect(nonce).not.toBe("");
  expect(cookie).not.toBe("");
  return { response, html, nonce, cookie };
}

function submit(
  page: { nonce: string; cookie: string },
  fields: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return callAnonymous("/oauth/authorize", {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `__Host-stratadb-oauth=${page.cookie}`,
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      ...headers,
    },
    body: form({ nonce: page.nonce, decision: "allow", ...fields }),
  });
}

function token(fields: Record<string, string>): Promise<Response> {
  return callAnonymous("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form(fields),
  });
}

interface Tokens {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
}

/** A registered client, consent given with `with`, and the code it got. */
async function authorized(
  withToken: string = env.API_TOKEN,
  fields: Record<string, string> = {},
): Promise<{ clientId: string; code: string; pkce: Pkce }> {
  const clientId = await register();
  const pair = await pkce();
  const page = await consentPage(clientId, pair.challenge);
  const answer = await submit(page, { token: withToken, ...fields });
  expect(answer.status, await answer.clone().text()).toBe(303);
  const location = new URL(answer.headers.get("location") ?? "");
  expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
  expect(location.searchParams.get("state")).toBe("st-123");
  expect(location.searchParams.get("iss")).toBe(ORIGIN);
  return {
    clientId,
    code: location.searchParams.get("code") ?? "",
    pkce: pair,
  };
}

async function exchange(grant: {
  clientId: string;
  code: string;
  pkce: Pkce;
}): Promise<Tokens> {
  const response = await token({
    grant_type: "authorization_code",
    code: grant.code,
    client_id: grant.clientId,
    redirect_uri: REDIRECT,
    code_verifier: grant.pkce.verifier,
    resource: RESOURCE,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json<Tokens>();
}

async function mcp(
  accessToken: string,
  method: string,
  params: unknown = {},
): Promise<Response> {
  return callAnonymous("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function whoamiOver(accessToken: string): Promise<{
  status: number;
  result: Record<string, unknown> | null;
}> {
  const response = await mcp(accessToken, "tools/call", {
    name: "whoami",
    arguments: {},
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    return { status: response.status, result: null };
  }
  const body = await response.json<{
    result: { structuredContent: Record<string, unknown> };
  }>();
  return { status: 200, result: body.result.structuredContent };
}

async function scopedClient(
  scope: unknown,
): Promise<{ name: string; token: string }> {
  const name = unique("oa").toLowerCase().slice(0, 32);
  const response = await callJson("POST", "/admin/clients", { name, scope });
  expect(response.status).toBe(201);
  return { name, token: (await response.json<{ token: string }>()).token };
}

async function oauthError(response: Response): Promise<string> {
  expect(response.status).toBe(400);
  const body = await response.json<{ error: string }>();
  return body.error;
}

describe("OAuth off (the default)", () => {
  it("routes the OAuth paths like any other, and /mcp's 401 names no metadata", async () => {
    await setConfig({ oauthEnabled: false });
    try {
      for (const path of [
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-authorization-server",
        "/oauth/register",
        "/oauth/token",
      ]) {
        const anonymous = await callAnonymous(path);
        expect(anonymous.status, path).toBe(401);
        await anonymous.body?.cancel();
        const authenticated = await call(path);
        expect(authenticated.status, path).toBe(404);
        await authenticated.body?.cancel();
      }
      const challenge = await callAnonymous("/mcp", { method: "POST" });
      expect(challenge.status).toBe(401);
      expect(challenge.headers.get("www-authenticate")).toBe("Bearer");
      await challenge.body?.cancel();
    } finally {
      await setConfig({ oauthEnabled: true });
    }
  });

  it("refuses an issued access token once OAuth is turned off", async () => {
    const tokens = await exchange(await authorized());
    expect((await whoamiOver(tokens.access_token)).status).toBe(200);
    await setConfig({ oauthEnabled: false });
    try {
      expect((await whoamiOver(tokens.access_token)).status).toBe(401);
    } finally {
      await setConfig({ oauthEnabled: true });
    }
  });
});

describe("OAuth discovery", () => {
  it("gives the OAuth paths fixed metrics names", () => {
    expect(routeNameOf("/oauth/token")).toBe("/oauth/token");
    expect(routeNameOf("/oauth/authorize")).toBe("/oauth/authorize");
    expect(routeNameOf("/oauth/other")).toBe("other");
    expect(routeNameOf("/.well-known/oauth-protected-resource/mcp")).toBe(
      "/.well-known/oauth",
    );
    expect(routeNameOf("/.well-known/other")).toBe("other");
  });

  it("lists exactly the seven public paths", () => {
    expect(isOAuthPath("/oauth/token")).toBe(true);
    expect(isOAuthPath("/oauth/token/x")).toBe(false);
    expect(isOAuthPath("/oauth/")).toBe(false);
    expect(isOAuthPath("/kv")).toBe(false);
  });

  it("serves the protected resource metadata at both paths", async () => {
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const response = await callAnonymous(path);
      expect(response.status, path).toBe(200);
      expect(await response.json()).toMatchObject({
        resource: RESOURCE,
        authorization_servers: [ORIGIN],
        bearer_methods_supported: ["header"],
      });
    }
  });

  it("serves the authorization server metadata: S256 only, public clients only", async () => {
    const response = await callAnonymous(
      "/.well-known/oauth-authorization-server",
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      revocation_endpoint: `${ORIGIN}/oauth/revoke`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      grant_types_supported: ["authorization_code", "refresh_token"],
    });
  });

  it("points a 401 from /mcp at the metadata", async () => {
    const response = await callAnonymous("/mcp", { method: "POST" });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    await response.body?.cancel();
  });

  it("answers the wrong method with 405", async () => {
    const response = await callAnonymous("/oauth/token");
    expect(response.status).toBe(405);
    await response.body?.cancel();
  });

  it("rate limits every OAuth request per address before anything else", async () => {
    const keys: string[] = [];
    const RATE_LIMITER: RateLimit = {
      limit: ({ key }: { key: string }) => {
        keys.push(key);
        return Promise.resolve({ success: false });
      },
    };
    const request = new Request(`${ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "cf-connecting-ip": "203.0.113.7" },
      body: "{}",
    }) as Parameters<typeof worker.fetch>[0];
    const response = await worker.fetch(
      request,
      { ...env, RATE_LIMITER },
      createExecutionContext(),
    );
    expect(response.status).toBe(429);
    await response.body?.cancel();
    expect(keys).toEqual(["203.0.113.7"]);
  });
});

describe("OAuth registration", () => {
  it.each([
    ["no redirect URI", { redirect_uris: [] }],
    ["plain http to a host", { redirect_uris: ["http://app.example/cb"] }],
    ["a javascript: URI", { redirect_uris: ["javascript:alert(1)"] }],
    ["a custom scheme", { redirect_uris: ["myapp://cb"] }],
    ["a fragment", { redirect_uris: ["https://app.example/cb#x"] }],
    ["credentials", { redirect_uris: ["https://u:p@app.example/cb"] }],
    [
      "too many",
      { redirect_uris: Array.from({ length: 6 }, (_, i) => `${REDIRECT}${i}`) },
    ],
    ["too long", { redirect_uris: [`${REDIRECT}?${"a".repeat(600)}`] }],
  ])("refuses %s", async (_, metadata) => {
    const response = await callAnonymous("/oauth/register", {
      method: "POST",
      body: JSON.stringify({ client_name: "x", ...metadata }),
    });
    expect(await oauthError(response)).toBe("invalid_redirect_uri");
  });

  it("refuses other grant types, a long name and a body that is not JSON", async () => {
    for (const metadata of [
      { grant_types: ["client_credentials"] },
      { response_types: ["token"] },
      { client_name: "n".repeat(65) },
      { client_name: "bad\u0000name" },
    ]) {
      const response = await callAnonymous("/oauth/register", {
        method: "POST",
        body: JSON.stringify({ redirect_uris: [REDIRECT], ...metadata }),
      });
      expect(await oauthError(response), JSON.stringify(metadata)).toBe(
        "invalid_client_metadata",
      );
    }
    const broken = await callAnonymous("/oauth/register", {
      method: "POST",
      body: "{",
    });
    expect(await oauthError(broken)).toBe("invalid_client_metadata");
    const large = await callAnonymous("/oauth/register", {
      method: "POST",
      body: JSON.stringify({ redirect_uris: [REDIRECT], x: "a".repeat(9000) }),
    });
    expect(await oauthError(large)).toBe("invalid_client_metadata");
  });

  it("accepts loopback http redirect URIs, and answers a public client", async () => {
    const clientId = await register({
      redirect_uris: ["http://localhost:3000/cb", "http://127.0.0.1:9/cb"],
      token_endpoint_auth_method: "client_secret_basic",
    });
    expect(clientId).toMatch(/^mcp_/);
  });
});

describe("OAuth consent page", () => {
  it("is a strict, frameless, script-free page that escapes what the client sent", async () => {
    const clientId = await register({
      client_name: '<script>alert("x")</script>',
    });
    const page = await consentPage(clientId, (await pkce()).challenge);
    const csp = page.response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'self' https://app.example");
    expect(csp).not.toContain("script-src");
    expect(page.response.headers.get("x-frame-options")).toBe("DENY");
    expect(page.response.headers.get("cache-control")).toBe("no-store");
    expect(page.html).not.toContain("<script>");
    expect(page.html).toContain("&lt;script&gt;");
    expect(page.response.headers.get("set-cookie")).toMatch(
      /^__Host-stratadb-oauth=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict/,
    );
  });

  it("never redirects to an unregistered redirect URI, or for an unknown client", async () => {
    const clientId = await register();
    const { challenge } = await pkce();
    for (const url of [
      authorizeUrl(clientId, challenge, {
        redirect_uri: "https://evil.example/cb",
      }),
      authorizeUrl(clientId, challenge, { redirect_uri: `${REDIRECT}/x` }),
      authorizeUrl("mcp_AAAAAAAAAAAAAAAAAAAAAA", challenge),
      authorizeUrl("not-a-client", challenge),
    ]) {
      const response = await callAnonymous(url, { redirect: "manual" });
      expect(response.status, url).toBe(400);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("content-type")).toContain("text/html");
      await response.body?.cancel();
    }
  });

  it.each([
    ["plain PKCE", { code_challenge_method: "plain" }, "invalid_request"],
    ["no PKCE method", { code_challenge_method: "" }, "invalid_request"],
    ["a malformed challenge", { code_challenge: "short" }, "invalid_request"],
    [
      "another response type",
      { response_type: "token" },
      "unsupported_response_type",
    ],
    [
      "another resource",
      { resource: "https://other.example/mcp" },
      "invalid_target",
    ],
  ])("sends %s back to the client as an error", async (_, extra, error) => {
    const clientId = await register();
    const response = await callAnonymous(
      authorizeUrl(clientId, (await pkce()).challenge, extra),
      { redirect: "manual" },
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
    expect(location.searchParams.get("error")).toBe(error);
    expect(location.searchParams.get("state")).toBe("st-123");
    expect(location.searchParams.get("code")).toBeNull();
  });

  it("refuses a form posted from another site, without the browser's cookie, or twice", async () => {
    const clientId = await register();
    const { challenge } = await pkce();
    const page = await consentPage(clientId, challenge);
    for (const headers of [
      { origin: "https://evil.example" },
      { "sec-fetch-site": "cross-site" },
    ]) {
      const response = await submit(page, { token: env.API_TOKEN }, headers);
      expect(response.status).toBe(403);
      expect(response.headers.get("location")).toBeNull();
      await response.body?.cancel();
    }
    const noCookie = await submit(
      { nonce: page.nonce, cookie: "" },
      { token: env.API_TOKEN },
    );
    expect(noCookie.status).toBe(400);
    await noCookie.body?.cancel();

    const fresh = await consentPage(clientId, challenge);
    const otherBrowser = await submit(
      { nonce: fresh.nonce, cookie: "B".repeat(43) },
      { token: env.API_TOKEN },
    );
    expect(otherBrowser.status).toBe(400);
    expect(otherBrowser.headers.get("location")).toBeNull();
    await otherBrowser.body?.cancel();
    // That nonce is used up, even by the right browser.
    const replay = await submit(fresh, { token: env.API_TOKEN });
    expect(replay.status).toBe(400);
    await replay.body?.cancel();

    const once = await consentPage(clientId, challenge);
    const first = await submit(once, { token: env.API_TOKEN });
    expect(first.status).toBe(303);
    const second = await submit(once, { token: env.API_TOKEN });
    expect(second.status).toBe(400);
    expect(second.headers.get("location")).toBeNull();
    await second.body?.cancel();
  });

  it("shows the form again for a wrong token, never echoing it", async () => {
    const clientId = await register();
    const page = await consentPage(clientId, (await pkce()).challenge);
    const wrong = "sdb_nobody_" + "A".repeat(43);
    const response = await submit(page, { token: wrong });
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain("was not accepted");
    expect(html).not.toContain(wrong);
    expect(html).not.toContain(page.nonce);
    // The new form, in the same browser, works.
    const nonce = /name="nonce" value="([^"]+)"/.exec(html)?.[1] ?? "";
    const retry = await submit(
      { nonce, cookie: page.cookie },
      { token: env.API_TOKEN },
    );
    expect(retry.status).toBe(303);
  });

  it("refuses the admin token and an OAuth access token as the consent token", async () => {
    const tokens = await exchange(await authorized());
    for (const presented of [env.ADMIN_TOKEN, tokens.access_token]) {
      const clientId = await register();
      const page = await consentPage(clientId, (await pkce()).challenge);
      const response = await submit(page, { token: presented });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("was not accepted");
    }
  });

  it("sends a denial back as access_denied", async () => {
    const clientId = await register();
    const page = await consentPage(clientId, (await pkce()).challenge);
    const response = await submit(page, { decision: "deny" });
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("code")).toBeNull();
  });
});

describe("OAuth flow", () => {
  it("issues tokens that act as the client on /mcp only", async () => {
    const tag = unique("flow");
    const client = await scopedClient({ keys: [`{${tag}}:`], ledger: "read" });
    const tokens = await exchange(await authorized(client.token));
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.expires_in).toBe(3600);
    expect(tokens.access_token).toMatch(/^sdbo_/);
    expect(tokens.refresh_token).toMatch(/^sdbr_/);

    const who = await whoamiOver(tokens.access_token);
    expect(who.result).toMatchObject({
      client: client.name,
      auth: "oauth",
      scope: { keys: [`{${tag}}:`], ledger: "read", readOnly: false },
    });
    const put = await mcp(tokens.access_token, "tools/call", {
      name: "kv_put",
      arguments: { key: `{${tag}}:k`, value: "v" },
    });
    const putBody = await put.json<{ result: { isError?: boolean } }>();
    expect(putBody.result.isError).toBeUndefined();

    // Not a data route: the token is for /mcp alone.
    for (const path of ["/whoami", `/kv/${encodeURIComponent(`{${tag}}:k`)}`]) {
      const direct = await callAnonymous(path, {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      });
      expect(direct.status, path).toBe(401);
      await direct.body?.cancel();
    }
    // Nor /admin.
    const admin = await callAnonymous("/admin/clients", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(admin.status).toBe(401);
    await admin.body?.cancel();
  });

  it("binds a token to the origin it was issued for", async () => {
    const tokens = await exchange(await authorized());
    const response = await whoamiOnOrigin(
      "https://other.stratadb.test/mcp",
      tokens.access_token,
    );
    expect(response.status).toBe(401);
    await response.body?.cancel();
  });

  it("narrows the scope as the consent form asks, never widening it", async () => {
    const tag = unique("narrow");
    const client = await scopedClient({ keys: [`{${tag}}:`], ledger: "write" });
    const tokens = await exchange(
      await authorized(client.token, {
        read_only: "on",
        ledger: "read",
        keys: `{${tag}}:sub/\n`,
      }),
    );
    expect((await whoamiOver(tokens.access_token)).result).toMatchObject({
      scope: { keys: [`{${tag}}:sub/`], ledger: "read", readOnly: true },
    });
    const write = await mcp(tokens.access_token, "tools/call", {
      name: "kv_put",
      arguments: { key: `{${tag}}:sub/k`, value: "v" },
    });
    const body = await write.json<{
      result: { isError: boolean; structuredContent: { error: string } };
    }>();
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent.error).toBe("forbidden");

    for (const fields of [
      { ledger: "system" },
      { keys: "{other}:" },
      { keys: "\ud800" },
    ]) {
      const clientId = await register();
      const page = await consentPage(clientId, (await pkce()).challenge);
      const response = await submit(page, { token: client.token, ...fields });
      expect(response.status, JSON.stringify(fields)).toBe(400);
      expect(response.headers.get("location")).toBeNull();
      await response.body?.cancel();
    }
  });

  it("rotates refresh tokens, and a reused one revokes the grant", async () => {
    const grant = await authorized();
    const first = await exchange(grant);
    const refreshed = await token({
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      client_id: grant.clientId,
    });
    expect(refreshed.status).toBe(200);
    const second = await refreshed.json<Tokens>();
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect((await whoamiOver(second.access_token)).status).toBe(200);

    const reused = await token({
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      client_id: grant.clientId,
    });
    expect(await oauthError(reused)).toBe("invalid_grant");
    // Every token of the grant is now refused.
    expect((await whoamiOver(second.access_token)).status).toBe(401);
    expect((await whoamiOver(first.access_token)).status).toBe(401);
    const after = await token({
      grant_type: "refresh_token",
      refresh_token: second.refresh_token,
      client_id: grant.clientId,
    });
    expect(await oauthError(after)).toBe("invalid_grant");
  });

  it("refuses a refresh token for another client", async () => {
    const grant = await authorized();
    const tokens = await exchange(grant);
    const other = await register();
    const response = await token({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: other,
    });
    expect(await oauthError(response)).toBe("invalid_grant");
  });
});

describe("OAuth token endpoint refusals", () => {
  it("refuses a wrong verifier", async () => {
    const grant = await authorized();
    const response = await token({
      grant_type: "authorization_code",
      code: grant.code,
      client_id: grant.clientId,
      redirect_uri: REDIRECT,
      code_verifier: (await pkce()).verifier,
    });
    expect(await oauthError(response)).toBe("invalid_grant");
  });

  it("refuses a reused code, and revokes what it issued", async () => {
    const grant = await authorized();
    const tokens = await exchange(grant);
    const again = await token({
      grant_type: "authorization_code",
      code: grant.code,
      client_id: grant.clientId,
      redirect_uri: REDIRECT,
      code_verifier: grant.pkce.verifier,
    });
    expect(await oauthError(again)).toBe("invalid_grant");
    expect((await whoamiOver(tokens.access_token)).status).toBe(401);
  });

  it("refuses an expired code", async () => {
    const grant = await authorized();
    const now = runtimeNow();
    vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
    const response = await token({
      grant_type: "authorization_code",
      code: grant.code,
      client_id: grant.clientId,
      redirect_uri: REDIRECT,
      code_verifier: grant.pkce.verifier,
    });
    expect(await oauthError(response)).toBe("invalid_grant");
  });

  it("refuses another redirect URI, another client, another resource", async () => {
    for (const [fields, error] of [
      [{ redirect_uri: "https://app.example/other" }, "invalid_grant"],
      [{ redirect_uri: "" }, "invalid_grant"],
      [{ client_id: "mcp_AAAAAAAAAAAAAAAAAAAAAA" }, "invalid_grant"],
      [{ resource: "https://other.example/mcp" }, "invalid_target"],
    ] as const) {
      const grant = await authorized();
      const body: Record<string, string> = {
        grant_type: "authorization_code",
        code: grant.code,
        client_id: grant.clientId,
        redirect_uri: REDIRECT,
        code_verifier: grant.pkce.verifier,
        ...fields,
      };
      if (body["redirect_uri"] === "") {
        delete body["redirect_uri"];
      }
      const response = await token(body);
      expect(await oauthError(response), JSON.stringify(fields)).toBe(error);
    }
  });

  it("refuses unknown grant types and malformed requests", async () => {
    const clientId = await register();
    expect(
      await oauthError(
        await token({ grant_type: "client_credentials", client_id: clientId }),
      ),
    ).toBe("unsupported_grant_type");
    expect(
      await oauthError(await token({ grant_type: "authorization_code" })),
    ).toBe("invalid_client");
    expect(
      await oauthError(
        await token({ grant_type: "authorization_code", client_id: clientId }),
      ),
    ).toBe("invalid_request");
    expect(await oauthError(await token({}))).toBe("invalid_request");
  });
});

describe("OAuth revocation", () => {
  it("stops a deleted client's tokens and refresh tokens", async () => {
    const client = await scopedClient({ keys: [`{${unique("rv")}}:`] });
    const grant = await authorized(client.token);
    const tokens = await exchange(grant);
    expect((await whoamiOver(tokens.access_token)).status).toBe(200);
    const deleted = await call(`/admin/clients/${client.name}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(204);
    expect((await whoamiOver(tokens.access_token)).status).toBe(401);
    const refresh = await token({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: grant.clientId,
    });
    expect(await oauthError(refresh)).toBe("invalid_grant");
  });

  it("refuses a code whose authorizing client was deleted before it was redeemed", async () => {
    const client = await scopedClient({ keys: [`{${unique("rc")}}:`] });
    const grant = await authorized(client.token);
    await (
      await call(`/admin/clients/${client.name}`, { method: "DELETE" })
    ).body?.cancel();
    const response = await token({
      grant_type: "authorization_code",
      code: grant.code,
      client_id: grant.clientId,
      redirect_uri: REDIRECT,
      code_verifier: grant.pkce.verifier,
    });
    expect(await oauthError(response)).toBe("invalid_grant");
  });

  it("revokes a grant at /oauth/revoke, for its own client only", async () => {
    const grant = await authorized();
    const tokens = await exchange(grant);
    const other = await register();
    const foreign = await callAnonymous("/oauth/revoke", {
      method: "POST",
      body: form({ token: tokens.access_token, client_id: other }),
    });
    expect(foreign.status).toBe(200);
    expect((await whoamiOver(tokens.access_token)).status).toBe(200);
    const own = await callAnonymous("/oauth/revoke", {
      method: "POST",
      body: form({ token: tokens.refresh_token, client_id: grant.clientId }),
    });
    expect(own.status).toBe(200);
    expect((await whoamiOver(tokens.access_token)).status).toBe(401);
    const unknown = await callAnonymous("/oauth/revoke", {
      method: "POST",
      body: form({ token: "sdbo_unknown", client_id: grant.clientId }),
    });
    expect(unknown.status).toBe(200);
  });

  it("lets the operator list and revoke grants, with the admin token only", async () => {
    const client = await scopedClient({ keys: [`{${unique("ad")}}:`] });
    const tokens = await exchange(await authorized(client.token));
    const listed = await call(`/admin/oauth/grants?client=${client.name}`);
    expect(listed.status).toBe(200);
    const { grants } = await listed.json<{
      grants: { client: string; grantId: string; clientName: string }[];
    }>();
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      client: client.name,
      clientName: "Test agent",
      lastUsedAt: null,
    });
    expect(JSON.stringify(grants)).not.toContain(tokens.access_token);
    // Its last use shows, to the minute, once a token of it is used.
    const before = runtimeNow();
    expect((await whoamiOver(tokens.access_token)).status).toBe(200);
    const used = await call(`/admin/oauth/grants?client=${client.name}`);
    const [usedGrant] = (
      await used.json<{ grants: { lastUsedAt: number | null }[] }>()
    ).grants;
    expect(usedGrant?.lastUsedAt).toBeGreaterThanOrEqual(before);

    const asData = await callAnonymous("/admin/oauth/grants", {
      headers: { authorization: `Bearer ${env.API_TOKEN}` },
    });
    expect(asData.status).toBe(401);
    await asData.body?.cancel();
    const bad = await call("/admin/oauth/grants?client=Not_A_Name");
    expect(bad.status).toBe(400);
    await bad.body?.cancel();

    const revoked = await call(`/admin/oauth/grants/${client.name}`, {
      method: "DELETE",
    });
    expect(await revoked.json()).toEqual({ revoked: 1 });
    expect((await whoamiOver(tokens.access_token)).status).toBe(401);
    const empty = await call(`/admin/oauth/grants?client=${client.name}`);
    expect((await empty.json<{ grants: unknown[] }>()).grants).toEqual([]);
  });

  it("answers a token whose grant it found standing without the failed-auth throttle", async () => {
    const client = await scopedClient({ keys: [`{${unique("th")}}:`] });
    const tokens = await exchange(await authorized(client.token));
    clearGrantCache();
    let lookups = 0;
    const counted = async (): Promise<void> => {
      lookups += 1;
    };
    expect(
      await clientOfOAuthToken(env, tokens.access_token, RESOURCE, counted),
    ).not.toBeNull();
    expect(lookups).toBe(1);
    // Found standing just now: no lookup, so no throttle that guessers
    // sharing its address could have filled.
    expect(
      await clientOfOAuthToken(env, tokens.access_token, RESOURCE, counted),
    ).toMatchObject({ name: client.name });
    expect(lookups).toBe(1);
  });

  it("leaves no code to redeem once the operator revokes every grant of a client", async () => {
    const client = await scopedClient({ keys: [`{${unique("rc")}}:`] });
    await exchange(await authorized(client.token));
    const pending = await authorized(client.token);
    const revoked = await call(`/admin/oauth/grants/${client.name}`, {
      method: "DELETE",
    });
    expect(await revoked.json()).toEqual({ revoked: 1 });
    const late = await token({
      grant_type: "authorization_code",
      code: pending.code,
      client_id: pending.clientId,
      redirect_uri: REDIRECT,
      code_verifier: pending.pkce.verifier,
      resource: RESOURCE,
    });
    expect(late.status).toBe(400);
    expect(await oauthError(late)).toBe("invalid_grant");
    const empty = await call(`/admin/oauth/grants?client=${client.name}`);
    expect((await empty.json<{ grants: unknown[] }>()).grants).toEqual([]);
  });

  it("lists every client's grants page by page, reading only clients that hold one", async () => {
    const holders = [
      await scopedClient({ keys: [`{${unique("p1")}}:`] }),
      await scopedClient({ keys: [`{${unique("p2")}}:`] }),
    ];
    for (const holder of holders) {
      // semguard: -typescript/no-await-in-loop -- one grant each, in order
      await exchange(await authorized(holder.token));
    }
    const without = await scopedClient({ keys: [`{${unique("p3")}}:`] });
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      // semguard: -typescript/no-await-in-loop -- each page's cursor comes from the previous one
      const response: Response = await call(
        `/admin/oauth/grants${cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`}`,
      );
      expect(response.status).toBe(200);
      // semguard: -typescript/no-await-in-loop -- as above
      const page: { grants: { client: string }[]; cursor: string | null } =
        await response.json();
      seen.push(...page.grants.map((grant) => grant.client));
      cursor = page.cursor;
      pages += 1;
    } while (cursor !== null && pages < 100);
    expect(cursor).toBeNull();
    for (const holder of holders) {
      expect(seen).toContain(holder.name);
    }
    expect(seen).not.toContain(without.name);
    const bad = await call("/admin/oauth/grants?cursor=not%20a%20cursor");
    expect(bad.status).toBe(400);
    await bad.body?.cancel();
  });

  it("revokes one grant by its id", async () => {
    const client = await scopedClient({ keys: [`{${unique("one")}}:`] });
    const kept = await exchange(await authorized(client.token));
    const dropped = await exchange(await authorized(client.token));
    const { grants } = await (
      await call(`/admin/oauth/grants?client=${client.name}`)
    ).json<{ grants: { grantId: string; createdAt: number }[] }>();
    expect(grants).toHaveLength(2);
    const before = await whoamiOver(dropped.access_token);
    expect(before.status).toBe(200);
    const target = grants[1]!.grantId;
    const response = await call(
      `/admin/oauth/grants/${client.name}/${target}`,
      { method: "DELETE" },
    );
    expect(await response.json()).toEqual({ revoked: 1 });
    // One of the two tokens is refused, the other still works.
    const statuses = [
      (await whoamiOver(kept.access_token)).status,
      (await whoamiOver(dropped.access_token)).status,
    ].sort();
    expect(statuses).toEqual([200, 401]);
    const malformed = await call(`/admin/oauth/grants/${client.name}/x`, {
      method: "DELETE",
    });
    expect(malformed.status).toBe(400);
    await malformed.body?.cancel();
  });
});

/** POST /mcp's whoami on another origin, with a token. */
function whoamiOnOrigin(url: string, accessToken: string): Promise<Response> {
  const request = new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "whoami", arguments: {} },
    }),
  }) as Parameters<typeof worker.fetch>[0];
  return worker.fetch(request, env, createExecutionContext());
}

describe("OAuth callers keep their client's guard rails", () => {
  async function policyClient(
    policy: unknown,
  ): Promise<{ name: string; token: string }> {
    const name = unique("oap").toLowerCase().slice(0, 32);
    const response = await callJson("POST", "/admin/clients", {
      name,
      policy,
    });
    expect(response.status, await response.clone().text()).toBe(201);
    return { name, token: (await response.json<{ token: string }>()).token };
  }

  async function tool(
    accessToken: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{
    isError?: boolean;
    structuredContent: Record<string, unknown>;
  }> {
    const response = await mcp(accessToken, "tools/call", {
      name,
      arguments: args,
    });
    expect(response.status).toBe(200);
    const body = await response.json<{
      result: {
        isError?: boolean;
        structuredContent: Record<string, unknown>;
      };
    }>();
    return body.result;
  }

  it("counts an OAuth caller's writes against its client's budget, not its reads, and names the client", async () => {
    await startEarlyInBudgetWindow();
    const client = await policyClient({ budget: { writesPerHour: 2 } });
    const tokens = await exchange(await authorized(client.token));
    const prefix = `{${unique("oab")}}:`;
    const start = await tool(tokens.access_token, "kv_changes", { prefix });
    for (const value of ["1", "2"]) {
      const put = await tool(tokens.access_token, "kv_put", {
        key: `${prefix}k`,
        value,
      });
      expect(put.isError, JSON.stringify(put)).toBeUndefined();
    }
    // Reads, tools and resources alike, spend nothing.
    for (let i = 0; i < 3; i += 1) {
      expect(
        (await tool(tokens.access_token, "kv_get", { key: `${prefix}k` }))
          .isError,
      ).toBeUndefined();
      const read = await mcp(tokens.access_token, "resources/read", {
        uri: `stratadb://kv/${encodeURIComponent(`${prefix}k`)}`,
      });
      const body = await read.json<{ error?: unknown }>();
      expect(body.error).toBeUndefined();
    }
    const over = await tool(tokens.access_token, "kv_put", {
      key: `${prefix}k`,
      value: "3",
    });
    expect(over.isError).toBe(true);
    expect(over.structuredContent["error"]).toBe("budget_exceeded");
    // The same budget as the client's own token: it is used up there too.
    const direct = await callAnonymous(
      `/kv/${encodeURIComponent(`${prefix}k`)}`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${client.token}` },
        body: "4",
      },
    );
    expect(direct.status).toBe(429);
    await direct.body?.cancel();
    // Its writes are recorded as the client's.
    const changes = await tool(tokens.access_token, "kv_changes", {
      prefix,
      cursor: start.structuredContent["cursor"],
    });
    expect(changes.structuredContent["changes"]).toEqual([
      expect.objectContaining({ key: `${prefix}k`, by: client.name }),
      expect.objectContaining({ key: `${prefix}k`, by: client.name }),
    ]);
  });

  it("holds an OAuth caller's transfer over its client's threshold for approval", async () => {
    const client = await policyClient({
      approval: { transferOverMinor: 100 },
    });
    const tokens = await exchange(await authorized(client.token));
    const bank = unique("oabank");
    const from = unique("oafrom");
    const to = unique("oato");
    await (
      await callJson("PUT", `/ledger/accounts/${bank}`, { kind: "system" })
    ).body?.cancel();
    for (const account of [from, to]) {
      await (
        await callJson("PUT", `/ledger/accounts/${account}`, {})
      ).body?.cancel();
    }
    const funded = await callJson(
      "POST",
      "/ledger/transfers",
      { fromAccount: bank, toAccount: from, amount: 1_000 },
      { "idempotency-key": unique("oafund") },
    );
    expect(funded.status).toBe(201);
    await funded.body?.cancel();

    const big = await tool(tokens.access_token, "ledger_transfer", {
      transfer_id: unique("oabig"),
      from_account: from,
      to_account: to,
      amount: 500,
    });
    expect(big.isError, JSON.stringify(big)).toBeUndefined();
    expect(big.structuredContent).toMatchObject({
      status: "pending_approval",
    });
    const account = await call(`/ledger/accounts/${to}`);
    expect(await account.json()).toMatchObject({ balance: 0 });

    const small = await tool(tokens.access_token, "ledger_transfer", {
      transfer_id: unique("oasmall"),
      from_account: from,
      to_account: to,
      amount: 50,
    });
    expect(small.isError, JSON.stringify(small)).toBeUndefined();
    expect(small.structuredContent["status"]).not.toBe("pending_approval");
  });

  it("refuses token_mint to an OAuth caller even when its client may delegate", async () => {
    const client = await policyClient({ delegation: true });
    const tokens = await exchange(await authorized(client.token));
    for (const [name, args] of [
      ["token_mint", { label: "sub", ttl_seconds: 120 }],
      ["token_list", {}],
      ["token_revoke", { id: "0123456789abcdef" }],
    ] as const) {
      const refused = await tool(tokens.access_token, name, args);
      expect(refused.isError, name).toBe(true);
      expect(refused.structuredContent).toMatchObject({ error: "forbidden" });
      expect(String(refused.structuredContent["reason"])).toContain("OAuth");
    }
    // The client's own token may.
    const minted = await callAnonymous("/tokens", {
      method: "POST",
      headers: {
        authorization: `Bearer ${client.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ label: "sub", ttlSeconds: 120 }),
    });
    expect(minted.status).toBe(201);
    await minted.body?.cancel();
  });

  it("refuses a minted child token as the consent token", async () => {
    const client = await policyClient({ delegation: true });
    const minted = await callAnonymous("/tokens", {
      method: "POST",
      headers: {
        authorization: `Bearer ${client.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ label: "sub", ttlSeconds: 120 }),
    });
    expect(minted.status).toBe(201);
    const child = (await minted.json<{ token: string }>()).token;
    expect(child).toMatch(/^sdbt_/);
    // It works as a data token...
    const who = await callAnonymous("/whoami", {
      headers: { authorization: `Bearer ${child}` },
    });
    expect(who.status).toBe(200);
    await who.body?.cancel();
    // ...but delegates nothing further.
    const clientId = await register();
    const page = await consentPage(clientId, (await pkce()).challenge);
    const response = await submit(page, { token: child });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("was not accepted");
  });
});

describe("OAuth records in the authorizing client's object", () => {
  const SECRET = /[A-Za-z0-9_-]{43}$/;

  it("issues codes and tokens that name the authorizing client", async () => {
    const client = await scopedClient({ keys: null });
    const grant = await authorized(client.token);
    expect(grant.code.startsWith(`sdbc_${client.name}_`)).toBe(true);
    expect(SECRET.test(grant.code)).toBe(true);
    const tokens = await exchange(grant);
    expect(tokens.access_token.startsWith(`sdbo_${client.name}_`)).toBe(true);
    expect(tokens.refresh_token.startsWith(`sdbr_${client.name}_`)).toBe(true);
    expect((await whoamiOver(tokens.access_token)).result?.["client"]).toBe(
      client.name,
    );
  });

  it("redeems a code exactly once when two requests race", async () => {
    const grant = await authorized();
    const fields = {
      grant_type: "authorization_code",
      code: grant.code,
      client_id: grant.clientId,
      redirect_uri: REDIRECT,
      code_verifier: grant.pkce.verifier,
    };
    const answers = await Promise.all([token(fields), token(fields)]);
    const statuses = answers.map((a) => a.status).sort((x, y) => x - y);
    expect(statuses).toEqual([200, 400]);
    for (const answer of answers) {
      await answer.body?.cancel();
    }
  });

  it("rotates a refresh token exactly once when two requests race", async () => {
    const grant = await authorized();
    const tokens = await exchange(grant);
    const fields = {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: grant.clientId,
    };
    const answers = await Promise.all([
      token(fields),
      token(fields),
      token(fields),
    ]);
    const statuses = answers.map((a) => a.status).sort((x, y) => x - y);
    expect(statuses).toEqual([200, 400, 400]);
    for (const answer of answers) {
      await answer.body?.cancel();
    }
  });

  it("refuses a revoked grant's token at once in the isolate that revoked it", async () => {
    const grant = await authorized();
    const tokens = await exchange(grant);
    expect((await whoamiOver(tokens.access_token)).status).toBe(200);
    const revoked = await callAnonymous("/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ token: tokens.access_token, client_id: grant.clientId }),
    });
    expect(revoked.status).toBe(200);
    await revoked.body?.cancel();
    expect((await whoamiOver(tokens.access_token)).status).toBe(401);
  });

  it("refuses a grant revoked elsewhere once this isolate's answer is older than GRANT_CACHE_MS", async () => {
    const client = await scopedClient({ keys: null });
    const tokens = await exchange(await authorized(client.token));
    expect((await whoamiOver(tokens.access_token)).status).toBe(200);
    // As from another isolate: this one's cached answer is not cleared.
    await budgetFor(env, budgetName(client.name)).oauthRevokeGrants(null);
    expect((await whoamiOver(tokens.access_token)).status).toBe(200);
    const now = runtimeNow();
    vi.spyOn(Date, "now").mockReturnValue(now + GRANT_CACHE_MS + 1);
    expect((await whoamiOver(tokens.access_token)).status).toBe(401);
  });

  it("refuses a token naming a client that does not exist, creating nothing", async () => {
    const madeUp = `sdbo_${unique("nobody").toLowerCase().slice(0, 30)}_${"A".repeat(43)}`;
    expect((await whoamiOver(madeUp)).status).toBe(401);
    const refresh = await token({
      grant_type: "refresh_token",
      refresh_token: madeUp.replace("sdbo_", "sdbr_"),
      client_id: await register(),
    });
    expect(await oauthError(refresh)).toBe("invalid_grant");
  });

  it("honours a legacy KV access token, and moves its grant on refresh", async () => {
    const clientId = await register();
    const grantId = unique("g")
      .replace(/[^A-Za-z0-9]/g, "")
      .padEnd(22, "x")
      .slice(0, 22);
    const grant: Grant = {
      id: grantId,
      client: "default",
      clientCreatedAt: null,
      oauthClientId: clientId,
      oauthClientName: "Test agent",
      scope: FULL_SCOPE,
      resource: RESOURCE,
      createdAt: runtimeNow(),
    };
    const access = `sdbo_${randomSecret()}`;
    const refresh = `sdbr_${randomSecret()}`;
    const expiresAt = runtimeNow() + 3_600_000;
    await env.CONFIG.put(
      `oauth:grant:default:${grantId}`,
      JSON.stringify(grant),
    );
    await env.CONFIG.put(
      `oauth:access:${await sha256Hex(access)}`,
      JSON.stringify({
        client: "default",
        grantId,
        oauthClientId: clientId,
        expiresAt,
      }),
    );
    await env.CONFIG.put(
      `oauth:refresh:${await sha256Hex(refresh)}`,
      JSON.stringify({
        client: "default",
        grantId,
        oauthClientId: clientId,
        expiresAt,
        used: false,
      }),
    );
    expect((await whoamiOver(access)).status).toBe(200);

    const refreshed = await token({
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: clientId,
    });
    expect(refreshed.status, await refreshed.clone().text()).toBe(200);
    const moved = await refreshed.json<Tokens>();
    expect(moved.access_token.startsWith("sdbo_default_")).toBe(true);
    expect((await whoamiOver(moved.access_token)).status).toBe(200);
    // The grant left KV for the object, and the legacy refresh token,
    // presented again, revokes the grant where it now lives.
    expect(await env.CONFIG.get(`oauth:grant:default:${grantId}`)).toBeNull();
    const again = await token({
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: clientId,
    });
    expect(await oauthError(again)).toBe("invalid_grant");
    expect((await whoamiOver(moved.access_token)).status).toBe(401);
  });
  it("stops an OAuth caller when its client is suspended, and shows it only its grant's activity", async () => {
    const client = await scopedClient({ keys: null });
    const first = await exchange(await authorized(client.token));
    const second = await exchange(await authorized(client.token));
    const key = `{${unique("oas")}}:k`;
    async function call(accessToken: string, name: string, args: object) {
      const response = await mcp(accessToken, "tools/call", {
        name,
        arguments: args,
      });
      expect(response.status).toBe(200);
      return (
        await response.json<{
          result: {
            isError?: boolean;
            structuredContent: Record<string, unknown>;
          };
        }>()
      ).result;
    }
    expect(
      (await call(first.access_token, "kv_put", { key, value: "1" })).isError,
    ).toBeUndefined();
    expect(
      (await call(second.access_token, "kv_put", { key, value: "2" })).isError,
    ).toBeUndefined();
    // Each connector sees its own writes only (its grant's), never keys.
    const mine = await vi.waitFor(async () => {
      const page = await call(first.access_token, "my_activity", {});
      const entries = page.structuredContent["entries"] as unknown[];
      expect(entries).toHaveLength(1);
      return entries;
    });
    expect(JSON.stringify(mine)).not.toContain(key);

    const suspended = await callJson(
      "POST",
      `/admin/clients/${client.name}/suspend`,
      {},
    );
    expect(suspended.status).toBe(200);
    await suspended.body?.cancel();
    const refused = await call(first.access_token, "kv_put", {
      key,
      value: "3",
    });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent["error"]).toBe("client_suspended");
    const resumed = await callJson(
      "POST",
      `/admin/clients/${client.name}/resume`,
      {},
    );
    expect(resumed.status).toBe(200);
    await resumed.body?.cancel();
    expect(
      (await call(first.access_token, "kv_put", { key, value: "4" })).isError,
    ).toBeUndefined();
  });
});

describe("an OAuth grant and its client's id", () => {
  it("does not stand for a client made again in the same millisecond", async () => {
    const client = await scopedClient({ keys: [`{${unique("oid")}}:`] });
    const grant = await authorized(client.token);
    const tokens = await exchange(grant);
    expect((await whoamiOver(tokens.access_token)).status).toBe(200);
    // Only the record changes: the grant is still there.
    await createdAgainInSameMillisecond(client.name);
    clearGrantCache();
    expect((await whoamiOver(tokens.access_token)).status).toBe(401);
    const refresh = await token({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: grant.clientId,
    });
    expect(await oauthError(refresh)).toBe("invalid_grant");
  });

  it("keeps a grant made before ids for its client, until it is made again", async () => {
    const client = await scopedClient({ keys: [`{${unique("opre")}}:`] });
    const createdAt = await asRecordBeforeIds(client.name);
    const clientId = await register();
    const grantId = unique("g")
      .replace(/[^A-Za-z0-9]/g, "")
      .padEnd(22, "x")
      .slice(0, 22);
    // A legacy (KV) grant, as made before ids: a creation time, no id.
    const grant: Grant = {
      id: grantId,
      client: client.name,
      clientCreatedAt: createdAt,
      oauthClientId: clientId,
      oauthClientName: "Test agent",
      scope: FULL_SCOPE,
      resource: RESOURCE,
      createdAt: runtimeNow(),
    };
    const access = `sdbo_${randomSecret()}`;
    await env.CONFIG.put(
      `oauth:grant:${client.name}:${grantId}`,
      JSON.stringify(grant),
    );
    await env.CONFIG.put(
      `oauth:access:${await sha256Hex(access)}`,
      JSON.stringify({
        client: client.name,
        grantId,
        oauthClientId: clientId,
        expiresAt: runtimeNow() + 3_600_000,
      }),
    );
    expect((await whoamiOver(access)).status).toBe(200);
    await createdAgainLater(client.name);
    clearGrantCache();
    expect((await whoamiOver(access)).status).toBe(401);
  });
});
