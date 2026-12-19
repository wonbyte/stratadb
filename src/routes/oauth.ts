/**
 * OAuth 2.1 for the MCP endpoint, as the MCP authorization specification
 * (2025-06-18, 2025-11-25) asks of a server: so that a hosted agent (a
 * claude.ai custom connector, another MCP client) can connect to `/mcp`
 * without being handed a token.
 *
 *   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728 metadata
 *   GET  /.well-known/oauth-authorization-server       RFC 8414 metadata
 *   POST /oauth/register     RFC 7591 dynamic client registration
 *   GET  /oauth/authorize    the consent page (authorization code + PKCE)
 *   POST /oauth/authorize    the consent form: a data token, then a code
 *   POST /oauth/token        authorization_code and refresh_token grants
 *   POST /oauth/revoke       RFC 7009 revocation
 *
 * Served only while the runtime configuration's `oauthEnabled` is on;
 * otherwise these paths are routed like any other (a bearer token first,
 * then 404). They are the deliberate exception to "every route but
 * /health is authenticated" (THREAT-MODEL.md, S12, I40): a client
 * registers and gets its token here, so it has none yet. Each request is
 * still rate limited first, per address (`route`, src/index.ts; semguard
 * `authenticated-routes`), and none of them reaches a data route, a
 * shard, a coordinator or /admin: they read and write OAuth records in
 * KV and in the client's Budget object (src/worker/oauth.ts), after the
 * residency check (`route`), and check a typed data token with the same code
 * as a bearer token (`requireConsentToken`, src/worker/auth.ts).
 *
 * The consent page is one of the two HTML pages this Worker serves (the
 * other is the operator console's, routes/console.ts): hand-written, no
 * script, no external asset, a strict Content-Security-Policy (styles by
 * nonce only, forms only to this origin and the client's redirect URI,
 * no framing), `X-Frame-Options: DENY`, and every value it shows escaped.
 * The human authorizes by typing a stratadb client token (or `API_TOKEN`),
 * proving they hold that authority; the application never sees it, and
 * gets an access token with that client's scope or a narrower one.
 *
 * Nothing here is logged but fixed names, counts and the client's name:
 * never a token, code, verifier, redirect URI or state (G1).
 */

import { DomainError } from "../core/errors";
import { log } from "../core/log";
import { requireConsentToken } from "../worker/auth";
import {
  dispatch,
  jsonResponse,
  readBodyText,
  readJsonObject,
  type RequestContext,
} from "../worker/http";
import {
  CHALLENGE_PATTERN,
  CLIENT_ID_PATTERN,
  MAX_REDIRECT_URI_LENGTH,
  narrowScope,
  OAUTH_RESOURCE_PATH,
  OAuthError,
  randomSecret,
  redeemCode,
  refreshTokens,
  registerClient,
  registrationOf,
  revokeToken,
  saveCode,
  savePending,
  takePending,
  type Registration,
  type TokenSet,
} from "../worker/oauth";
import { clientByName } from "../worker/clients";
import { digestsEqual, sha256Hex } from "../core/digest";

const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";
const PROTECTED_RESOURCE_MCP_PATH = "/.well-known/oauth-protected-resource/mcp";
const AUTHORIZATION_SERVER_PATH = "/.well-known/oauth-authorization-server";
const REGISTER_PATH = "/oauth/register";
const AUTHORIZE_PATH = "/oauth/authorize";
const TOKEN_PATH = "/oauth/token";
const REVOKE_PATH = "/oauth/revoke";

/**
 * Every path served without a bearer token while OAuth is on: exactly
 * these, compared whole. semguard `authenticated-routes` holds that this
 * set lists only these literals.
 */
const OAUTH_PATHS: ReadonlySet<string> = new Set([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-authorization-server",
  "/oauth/register",
  "/oauth/authorize",
  "/oauth/token",
  "/oauth/revoke",
]);

/** Whether a path is one of the OAuth endpoints (compared whole). */
export function isOAuthPath(path: string): boolean {
  return OAUTH_PATHS.has(path);
}

const COOKIE_HEADER = "cookie";
const ORIGIN_HEADER = "origin";
const FETCH_SITE_HEADER = "sec-fetch-site";

/**
 * The cookie that binds a consent form to the browser it was shown in:
 * `__Host-` (Secure, Path=/, no Domain), HttpOnly and SameSite=Strict, so
 * another site can neither set it nor have it sent with a form it posts.
 */
const BROWSER_COOKIE = "__Host-stratadb-oauth";
const BROWSER_COOKIE_PATTERN =
  /(?:^|;\s*)__Host-stratadb-oauth=([A-Za-z0-9_-]{43})(?:;|$)/;

/** The largest body of a registration, a consent form, a token request. */
const MAX_REGISTER_BODY_BYTES = 8 * 1024;
const MAX_FORM_BODY_BYTES = 16 * 1024;

/** What the GET and POST of /oauth/authorize take, each checked whole. */
const NONCE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const STATE_PATTERN = /^[\x20-\x7e]{1,512}$/;
const URI_PATTERN = new RegExp(`^[\\x21-\\x7e]{1,${MAX_REDIRECT_URI_LENGTH}}$`);
const TOKEN_FIELD_PATTERN = /^[\x21-\x7e]{1,512}$/;
const LEDGER_FIELD_PATTERN = /^(|none|read|write|system)$/;
const KEYS_FIELD_PATTERN = /^[\s\S]{0,12000}$/u;
const CHECKBOX_PATTERN = /^on$/;
const DECISION_PATTERN = /^(allow|deny)$/;
const WORD_PATTERN = /^[a-z_]{1,32}$/;
const VERIFIER_FIELD_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const GRANT_TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,96}$/;

/** The MCP endpoint's URL on this origin: the resource tokens are for. */
function resourceOf(ctx: RequestContext): string {
  return `${ctx.url.origin}${OAUTH_RESOURCE_PATH}`;
}

/**
 * The `WWW-Authenticate` of a 401 from `/mcp` while OAuth is on: where
 * the protected resource metadata is (RFC 9728 section 5.1).
 */
export function mcpChallenge(origin: string): string {
  return `Bearer resource_metadata="${origin}${PROTECTED_RESOURCE_MCP_PATH}"`;
}

/** RFC 9728: the MCP endpoint, served by this Worker as its own server. */
function protectedResource(ctx: RequestContext): Response {
  return jsonResponse(
    200,
    {
      resource: resourceOf(ctx),
      authorization_servers: [ctx.url.origin],
      bearer_methods_supported: ["header"],
      resource_name: "stratadb MCP server",
    },
    { "cache-control": "max-age=300" },
  );
}

/** RFC 8414: what this authorization server supports, and only that. */
function authorizationServer(ctx: RequestContext): Response {
  const origin = ctx.url.origin;
  return jsonResponse(
    200,
    {
      issuer: origin,
      authorization_endpoint: `${origin}${AUTHORIZE_PATH}`,
      token_endpoint: `${origin}${TOKEN_PATH}`,
      registration_endpoint: `${origin}${REGISTER_PATH}`,
      revocation_endpoint: `${origin}${REVOKE_PATH}`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
      // A client id that is a URL would have to be fetched (G3).
      client_id_metadata_document_supported: false,
    },
    { "cache-control": "max-age=300" },
  );
}

function oauthError(
  error: string,
  description: string,
  status = 400,
): Response {
  return jsonResponse(status, { error, error_description: description });
}

/** POST /oauth/register (RFC 7591): public clients only. */
async function register(ctx: RequestContext): Promise<Response> {
  let metadata: Record<string, unknown>;
  try {
    metadata = await readJsonObject(ctx.request, MAX_REGISTER_BODY_BYTES);
  } catch (error) {
    if (error instanceof DomainError) {
      return oauthError("invalid_client_metadata", error.message);
    }
    throw error;
  }
  let registration: Registration;
  try {
    registration = await registerClient(ctx.env.CONFIG, metadata);
  } catch (error) {
    if (error instanceof DomainError) {
      return oauthError(
        error.message.includes("redirect")
          ? "invalid_redirect_uri"
          : "invalid_client_metadata",
        error.message,
      );
    }
    throw error;
  }
  log("info", "oauth client registered", { requestId: ctx.requestId });
  return jsonResponse(201, {
    client_id: registration.clientId,
    client_id_issued_at: Math.floor(registration.createdAt / 1_000),
    client_name: registration.clientName,
    redirect_uris: registration.redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
}

// The consent page

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const STYLE = [
  "body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1rem;color:#1a1a1a;background:#fff}",
  "h1{font-size:1.4rem}",
  ".warn{border-left:4px solid #b45309;padding:.5rem .75rem;background:#fef3c7}",
  ".error{border-left:4px solid #b91c1c;padding:.5rem .75rem;background:#fee2e2}",
  "label{display:block;margin-top:1rem;font-weight:600}",
  "input[type=password],select,textarea{width:100%;box-sizing:border-box;padding:.4rem;font:inherit}",
  ".check{font-weight:400}",
  "button{margin-top:1.25rem;margin-right:.5rem;padding:.5rem 1rem;font:inherit}",
  "small{color:#555}",
  "@media (prefers-color-scheme:dark){body{background:#111;color:#eee}.warn{background:#3b2a05}.error{background:#3b0d0d}small{color:#aaa}}",
].join("");

/**
 * An HTML response with the page's headers: a CSP that allows no script,
 * no external resource, styles only by this response's nonce, forms only
 * to this origin and `formTarget` (the client's redirect URI's origin, to
 * which the answer redirects), and no framing.
 */
function html(
  status: number,
  title: string,
  body: string,
  formTarget: string | null,
  headers: Record<string, string> = {},
): Response {
  const nonce = randomSecret(16);
  const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title><style nonce="${nonce}">${STYLE}</style></head><body>${body}</body></html>`;
  const formAction = formTarget === null ? "'none'" : `'self' ${formTarget}`;
  return new Response(page, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

/** A page that says what went wrong and sends nobody anywhere. */
function errorPage(status: number, message: string): Response {
  return html(
    status,
    "stratadb authorization",
    `<h1>Authorization failed</h1><p class="error">${escapeHtml(message)}</p><p>Close this page and start again from your application.</p>`,
    null,
  );
}

function consentPage(
  ctx: RequestContext,
  registration: Registration,
  redirectUri: string,
  nonce: string,
  problem: string | null,
  cookie: string | null,
): Response {
  const name = escapeHtml(registration.clientName);
  const target = new URL(redirectUri);
  const body = [
    `<h1>Authorize ${name}</h1>`,
    `<p><strong>${name}</strong> asks to use the stratadb MCP server at <code>${escapeHtml(resourceOf(ctx))}</code>. If you allow it, you will be sent back to <strong>${escapeHtml(target.host)}</strong>.</p>`,
    `<p class="warn">Only continue if you started this from that application just now. Enter a stratadb token below: the application gets what that token may do, or less as you choose, through the MCP server only, for up to 30 days unless the grant or the token's client is revoked. It never sees the token itself.</p>`,
    problem === null
      ? ""
      : `<p class="error" role="alert">${escapeHtml(problem)}</p>`,
    `<form method="post" action="${AUTHORIZE_PATH}">`,
    `<input type="hidden" name="nonce" value="${escapeHtml(nonce)}">`,
    `<label for="token">stratadb token</label><input id="token" name="token" type="password" autocomplete="off" required><small>A client token (sdb_...) an operator gave you, or the deployment's API token.</small>`,
    `<label class="check"><input type="checkbox" name="read_only"> Read only: the application may not write</label>`,
    `<label for="ledger">Ledger access</label><select id="ledger" name="ledger"><option value="">The token's own</option><option value="none">None</option><option value="read">Read</option><option value="write">Write</option><option value="system">System</option></select>`,
    `<label for="keys">Key prefixes (optional, one per line)</label><textarea id="keys" name="keys" rows="3"></textarea><small>Leave empty for the token's own keys; each prefix must lie under one of them.</small>`,
    `<button type="submit" name="decision" value="allow">Allow</button><button type="submit" name="decision" value="deny" formnovalidate>Deny</button>`,
    `</form>`,
  ].join("");
  return html(
    problem === null ? 200 : 400,
    `Authorize ${registration.clientName}`,
    body,
    target.origin,
    cookie === null
      ? {}
      : {
          "set-cookie": `${BROWSER_COOKIE}=${cookie}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=600`,
        },
  );
}

/** The browser cookie of this request, when it has a well-formed one. */
function browserCookie(ctx: RequestContext): string | null {
  const header = ctx.request.headers.get(COOKIE_HEADER) ?? "";
  return BROWSER_COOKIE_PATTERN.exec(header)?.[1] ?? null;
}

/** The redirect back to the client, with RFC 9207's `iss`. */
function redirectBack(
  ctx: RequestContext,
  redirectUri: string,
  params: Readonly<Record<string, string | null>>,
  status = 303,
): Response {
  const query = Object.entries({ ...params, iss: ctx.url.origin })
    .filter((entry): entry is [string, string] => entry[1] !== null)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join("&");
  const location = `${redirectUri}${redirectUri.includes("?") ? "&" : "?"}${query}`;
  return new Response(null, { status, headers: { location } });
}

/**
 * GET /oauth/authorize: checks the request and shows the consent page.
 * An unknown client or a redirect URI it did not register is answered
 * with an error page, never a redirect (no open redirect); every other
 * mistake is sent back to the client's redirect URI as RFC 6749 says.
 */
async function authorizePage(ctx: RequestContext): Promise<Response> {
  const params = ctx.url.searchParams;
  const clientId = params.get("client_id");
  if (clientId === null || !CLIENT_ID_PATTERN.test(clientId)) {
    return errorPage(400, "The application did not send a valid client_id.");
  }
  const registration = await registrationOf(ctx.env.CONFIG, clientId);
  if (registration === null) {
    return errorPage(
      400,
      "This application is not registered here, or its registration expired.",
    );
  }
  const asked = params.get("redirect_uri");
  if (asked !== null && !URI_PATTERN.test(asked)) {
    return errorPage(
      400,
      "The redirect URI is not one this application registered.",
    );
  }
  const redirectUri =
    asked ??
    (registration.redirectUris.length === 1
      ? (registration.redirectUris[0] ?? null)
      : null);
  if (
    redirectUri === null ||
    !registration.redirectUris.includes(redirectUri)
  ) {
    return errorPage(
      400,
      "The redirect URI is not one this application registered.",
    );
  }
  const state = params.get("state");
  if (state !== null && !STATE_PATTERN.test(state)) {
    return redirectBack(
      ctx,
      redirectUri,
      {
        error: "invalid_request",
        error_description: "state must be 1 to 512 printable ASCII characters",
      },
      302,
    );
  }
  const fail = (error: string, description: string) =>
    redirectBack(
      ctx,
      redirectUri,
      { error, error_description: description, state },
      302,
    );
  if (params.get("response_type") !== "code") {
    return fail("unsupported_response_type", "response_type must be code");
  }
  if (params.get("code_challenge_method") !== "S256") {
    return fail(
      "invalid_request",
      "PKCE is required, with code_challenge_method S256",
    );
  }
  const challenge = params.get("code_challenge");
  if (challenge === null || !CHALLENGE_PATTERN.test(challenge)) {
    return fail(
      "invalid_request",
      "code_challenge must be a base64url SHA-256 (43 characters)",
    );
  }
  const resource = params.get("resource");
  if (
    resource !== null &&
    (!URI_PATTERN.test(resource) || resource !== resourceOf(ctx))
  ) {
    return fail("invalid_target", "resource must be this server's /mcp URL");
  }
  const existing = browserCookie(ctx);
  const cookie = existing ?? randomSecret();
  const nonce = await savePending(ctx.env.CONFIG, {
    clientId,
    redirectUri,
    codeChallenge: challenge,
    state,
    resource: resourceOf(ctx),
    browser: await sha256Hex(cookie),
  });
  // Set again even when the browser had it, so that it outlives this form.
  return consentPage(ctx, registration, redirectUri, nonce, null, cookie);
}

/** Refuses a consent form posted from anywhere but this origin's page. */
function crossSite(ctx: RequestContext): boolean {
  const origin = ctx.request.headers.get(ORIGIN_HEADER);
  if (origin !== null && origin !== ctx.url.origin) {
    return true;
  }
  const site = ctx.request.headers.get(FETCH_SITE_HEADER);
  return site !== null && site !== "same-origin";
}

/**
 * POST /oauth/authorize: the consent form. The form's nonce names the
 * authorization request it was shown for (client, redirect URI, PKCE
 * challenge, state: none of them taken from the form), once, and only
 * from the browser it was shown in (its cookie's digest). The token is
 * checked as a bearer token would be, never echoed or logged; a wrong one
 * shows the form again under a new nonce.
 */
async function authorizeDecision(ctx: RequestContext): Promise<Response> {
  if (crossSite(ctx)) {
    return errorPage(403, "This form may only be sent from its own page.");
  }
  const form = new URLSearchParams(
    await readBodyText(ctx.request, MAX_FORM_BODY_BYTES),
  );
  const nonce = form.get("nonce");
  if (nonce === null || !NONCE_PATTERN.test(nonce)) {
    return errorPage(400, "This form is not valid.");
  }
  const pending = await takePending(ctx.env.CONFIG, nonce);
  const cookie = browserCookie(ctx);
  if (
    pending === null ||
    cookie === null ||
    !digestsEqual(pending.browser, await sha256Hex(cookie))
  ) {
    return errorPage(
      400,
      "This form expired, was already sent, or was not opened in this browser.",
    );
  }
  const registration = await registrationOf(ctx.env.CONFIG, pending.clientId);
  if (
    registration === null ||
    !registration.redirectUris.includes(pending.redirectUri)
  ) {
    return errorPage(400, "This application's registration expired.");
  }
  const decision = form.get("decision");
  if (decision === null || !DECISION_PATTERN.test(decision)) {
    return errorPage(400, "This form is not valid.");
  }
  if (decision === "deny") {
    return redirectBack(ctx, pending.redirectUri, {
      error: "access_denied",
      error_description: "the request was denied",
      state: pending.state,
    });
  }
  const again = async (problem: string) => {
    const { expiresAt: _expired, ...asked } = pending;
    const next = await savePending(ctx.env.CONFIG, asked);
    return consentPage(
      ctx,
      registration,
      pending.redirectUri,
      next,
      problem,
      null,
    );
  };
  const token = form.get("token");
  if (token === null || !TOKEN_FIELD_PATTERN.test(token)) {
    return again("Enter a stratadb token.");
  }
  const readOnly = form.get("read_only");
  const ledger = form.get("ledger");
  const keys = form.get("keys");
  if (
    (readOnly !== null && !CHECKBOX_PATTERN.test(readOnly)) ||
    (ledger !== null && !LEDGER_FIELD_PATTERN.test(ledger)) ||
    (keys !== null && !KEYS_FIELD_PATTERN.test(keys))
  ) {
    return again("The form's options are not valid.");
  }
  let caller: Awaited<ReturnType<typeof requireConsentToken>>;
  try {
    caller = await requireConsentToken(
      ctx.request,
      ctx.env,
      ctx.requestId,
      token,
    );
  } catch (error) {
    if (error instanceof DomainError && error.code === "unauthorized") {
      return again("That token was not accepted. Check it and try again.");
    }
    if (error instanceof DomainError) {
      return errorPage(
        503,
        "Authentication is not available on this deployment.",
      );
    }
    throw error;
  }
  let scope: ReturnType<typeof narrowScope>;
  try {
    scope = narrowScope(caller.scope, {
      readOnly: readOnly === "on",
      ledger,
      keys: (keys ?? "").split(/\r?\n/).map((line) => line.trim()),
    });
  } catch (error) {
    if (error instanceof DomainError) {
      return again(error.message);
    }
    throw error;
  }
  const createdAt =
    caller.auth === "api-token"
      ? null
      : await clientCreatedAt(ctx, caller.client);
  const code = await saveCode(ctx.env, {
    clientId: pending.clientId,
    redirectUri: pending.redirectUri,
    codeChallenge: pending.codeChallenge,
    grant: {
      client: caller.client,
      clientCreatedAt: createdAt,
      oauthClientId: pending.clientId,
      oauthClientName: registration.clientName,
      scope,
      resource: pending.resource,
    },
  });
  const client: string = caller.client;
  log("info", "oauth consent given", { requestId: ctx.requestId, client });
  return redirectBack(ctx, pending.redirectUri, { code, state: pending.state });
}

/** The creation time of the client a consent token belongs to. */
async function clientCreatedAt(
  ctx: RequestContext,
  client: string,
): Promise<number | null> {
  const record = await clientByName(ctx.env, client);
  return record?.createdAt ?? null;
}

// Token and revocation endpoints

/** POST /oauth/token. */
async function token(ctx: RequestContext): Promise<Response> {
  let text: string;
  try {
    text = await readBodyText(ctx.request, MAX_FORM_BODY_BYTES);
  } catch (error) {
    if (error instanceof DomainError) {
      return oauthError("invalid_request", error.message);
    }
    throw error;
  }
  const form = new URLSearchParams(text);
  const grantType = form.get("grant_type");
  if (grantType === null || !WORD_PATTERN.test(grantType)) {
    return oauthError("invalid_request", "grant_type is required");
  }
  const clientId = form.get("client_id");
  if (clientId === null || !CLIENT_ID_PATTERN.test(clientId)) {
    return oauthError(
      "invalid_client",
      "client_id is required: a registered client's id",
    );
  }
  const resource = form.get("resource");
  if (resource !== null && !URI_PATTERN.test(resource)) {
    return oauthError(
      "invalid_target",
      "resource must be this server's /mcp URL",
    );
  }
  try {
    let tokens: TokenSet;
    if (grantType === "authorization_code") {
      const code = form.get("code");
      const redirectUri = form.get("redirect_uri");
      const verifier = form.get("code_verifier");
      if (
        code === null ||
        !GRANT_TOKEN_PATTERN.test(code) ||
        verifier === null ||
        !VERIFIER_FIELD_PATTERN.test(verifier) ||
        (redirectUri !== null && !URI_PATTERN.test(redirectUri))
      ) {
        return oauthError(
          "invalid_request",
          "code, code_verifier and redirect_uri are required",
        );
      }
      tokens = await redeemCode(ctx.env, ctx.env.CONFIG, {
        code,
        clientId,
        redirectUri,
        verifier,
        resource,
        expectedResource: resourceOf(ctx),
      });
    } else if (grantType === "refresh_token") {
      const refreshToken = form.get("refresh_token");
      if (refreshToken === null || !GRANT_TOKEN_PATTERN.test(refreshToken)) {
        return oauthError("invalid_request", "refresh_token is required");
      }
      tokens = await refreshTokens(ctx.env, ctx.env.CONFIG, {
        refreshToken,
        clientId,
        resource,
        expectedResource: resourceOf(ctx),
      });
    } else {
      return oauthError(
        "unsupported_grant_type",
        "grant_type must be authorization_code or refresh_token",
      );
    }
    const grant: "authorization_code" | "refresh_token" = grantType;
    log("info", "oauth tokens issued", { requestId: ctx.requestId, grant });
    return jsonResponse(200, tokens, { pragma: "no-cache" });
  } catch (error) {
    if (error instanceof OAuthError) {
      log("info", "oauth grant refused", { requestId: ctx.requestId });
      return oauthError(error.code, error.description);
    }
    throw error;
  }
}

/** POST /oauth/revoke (RFC 7009): 200 whether or not the token was known. */
async function revoke(ctx: RequestContext): Promise<Response> {
  const form = new URLSearchParams(
    await readBodyText(ctx.request, MAX_FORM_BODY_BYTES),
  );
  const presented = form.get("token");
  const clientId = form.get("client_id");
  if (presented === null || !GRANT_TOKEN_PATTERN.test(presented)) {
    return oauthError("invalid_request", "token is required");
  }
  if (clientId === null || !CLIENT_ID_PATTERN.test(clientId)) {
    return oauthError("invalid_client", "client_id is required");
  }
  await revokeToken(ctx.env, ctx.env.CONFIG, presented, clientId);
  return new Response(null, { status: 200 });
}

/**
 * Routes an OAuth path. Reached only from `route` (src/index.ts), while
 * OAuth is on, after the rate limit and before any authentication.
 */
export function handleOAuth(ctx: RequestContext): Promise<Response> | Response {
  switch (ctx.url.pathname) {
    case PROTECTED_RESOURCE_PATH:
    case PROTECTED_RESOURCE_MCP_PATH:
      return dispatch(ctx, { GET: protectedResource });
    case AUTHORIZATION_SERVER_PATH:
      return dispatch(ctx, { GET: authorizationServer });
    case REGISTER_PATH:
      return dispatch(ctx, { POST: register });
    case AUTHORIZE_PATH:
      return dispatch(ctx, { GET: authorizePage, POST: authorizeDecision });
    case TOKEN_PATH:
      return dispatch(ctx, { POST: token });
    case REVOKE_PATH:
      return dispatch(ctx, { POST: revoke });
    default:
      throw new DomainError("not_found", "no such route");
  }
}
