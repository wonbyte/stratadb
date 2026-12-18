/**
 * OAuth 2.1 for the MCP endpoint: what is stored, and how a token is
 * checked. The HTTP side (metadata, registration, the consent page, the
 * token and revocation endpoints) is src/routes/oauth.ts.
 *
 * An OAuth access token is a delegation of a data credential an operator
 * already gave out: a human who holds a client token (or `API_TOKEN`)
 * enters it on the consent page, and the access token issued acts as that
 * client, with its scope or a narrower one, on `/mcp` alone. It adds no
 * authority: nothing an access token may do is beyond the token that
 * authorized it, and it never opens a data route or /admin
 * (THREAT-MODEL.md, S12).
 *
 * Everything is kept in the CONFIG namespace under `oauth:`, every secret
 * only as its SHA-256 (I41):
 *
 *   oauth:client:<client_id>             a registered client (RFC 7591):
 *                                        its name and redirect URIs; kept a
 *                                        day until a grant uses it, then
 *                                        90 days from its latest token
 *   oauth:pending:<sha256 of nonce>      a consent form shown, bound to
 *                                        its authorization request and to
 *                                        the browser's cookie (10 minutes)
 *   oauth:code:<sha256 of code>          an authorization code (60 s), or,
 *                                        once redeemed, a marker that it
 *                                        was, naming the grant it made
 *   oauth:grant:<client>:<grant id>      a grant: the stratadb client, its
 *                                        creation time, the narrowed scope
 *                                        and the resource (30 days from its
 *                                        latest refresh)
 *   oauth:access:<sha256 of token>       an access token (1 hour): its grant
 *   oauth:refresh:<sha256 of token>      a refresh token (30 days): its
 *                                        grant, and whether it was used
 *
 * A token is looked up by its digest, the KV key: timing can at most tell
 * which digests exist, which says nothing about any token (a 256-bit
 * random value), so there is no secret to compare in constant time; PKCE
 * verifiers are compared as digests in constant time.
 *
 * Revocation: deleting a grant revokes every token it issued (access
 * tokens check their grant on every use); deleting a client revokes all
 * its grants (each checks that the client still exists with the creation
 * time it was granted under, so a client created again under the name
 * is not covered). Workers KV is eventually consistent and caches reads
 * for up to a minute, so, as for client tokens (N4), a revocation takes
 * up to about two minutes to be seen everywhere; and KV has no conditional
 * write, so a code or a refresh token redeemed twice at once in two
 * locations can be honoured twice (N12): only by someone who holds it and,
 * for a code, the PKCE verifier.
 */

import { digestsEqual, sha256Hex } from "../core/digest";
import { DomainError } from "../core/errors";
import { validatePrefix } from "../core/validation";
import {
  clientByName,
  CLIENT_NAME_PATTERN,
  DEFAULT_CLIENT,
  LEDGER_ACCESS,
  MAX_SCOPE_PREFIXES,
  NO_POLICY,
  type ClientPolicy,
  type ClientScope,
  type LedgerAccess,
} from "./clients";

/** The one protected resource: the MCP endpoint (routes/data.ts MCP_PATH). */
export const OAUTH_RESOURCE_PATH = "/mcp";

/** How long an authorization code lives, in seconds (KV's least TTL). */
export const CODE_TTL_SECONDS = 60;
/** How long an access token lives, in seconds. */
export const ACCESS_TOKEN_TTL_SECONDS = 3_600;
/** How long a refresh token, and an unused grant, live, in seconds. */
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3_600;
/** How long a consent form may be submitted, in seconds. */
export const PENDING_TTL_SECONDS = 600;
/** A registration no grant has used yet: a day, so spam drains away. */
const UNUSED_REGISTRATION_TTL_SECONDS = 24 * 3_600;
/** A registration a grant used: 90 days from its latest token. */
const REGISTRATION_TTL_SECONDS = 90 * 24 * 3_600;

/** Most redirect URIs one registration may list, and their longest. */
export const MAX_REDIRECT_URIS = 5;
export const MAX_REDIRECT_URI_LENGTH = 512;
/** Longest client name a registration may give. */
export const MAX_CLIENT_NAME_LENGTH = 64;

const PREFIX = "oauth:";

/** 32 random bytes, base64url: 43 characters. */
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** An access token: `sdbo_` and a secret. No client token looks like it. */
const ACCESS_TOKEN_PATTERN = /^sdbo_[A-Za-z0-9_-]{43}$/;
/** A refresh token: `sdbr_` and a secret. */
const REFRESH_TOKEN_PATTERN = /^sdbr_[A-Za-z0-9_-]{43}$/;
/** A registered client's id: `mcp_` and 16 random bytes. */
export const CLIENT_ID_PATTERN = /^mcp_[A-Za-z0-9_-]{22}$/;
/** A grant's id: 16 random bytes. */
const GRANT_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
/** A PKCE verifier (RFC 7636 section 4.1). */
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
/** An S256 challenge: a SHA-256, base64url. */
export const CHALLENGE_PATTERN = SECRET_PATTERN;

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** `bytes` random bytes, base64url. */
export function randomSecret(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** Whether a bearer token has an access token's shape (no lookup). */
export function looksLikeOAuthToken(presented: string): boolean {
  return ACCESS_TOKEN_PATTERN.test(presented);
}

/** The PKCE S256 challenge of a verifier: base64url(SHA-256(verifier)). */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return base64url(new Uint8Array(digest));
}

/** Whether a verifier is well formed and matches the challenge. */
export async function verifierMatches(
  verifier: string,
  challenge: string,
): Promise<boolean> {
  if (!VERIFIER_PATTERN.test(verifier)) {
    return false;
  }
  // Both 43 characters; compared in constant time all the same.
  return digestsEqual(await pkceChallenge(verifier), challenge);
}

// Registration (RFC 7591)

/** A registered client. */
export interface Registration {
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUris: readonly string[];
  readonly createdAt: number;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * A redirect URI a client may register: an absolute `https` URL, or an
 * `http` one to a loopback address (a native app's local listener, RFC
 * 8252), without a fragment, credentials or whitespace. Anything else
 * (another scheme, `javascript:`, a plain `http` host) is refused.
 */
export function isValidRedirectUri(raw: unknown): raw is string {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_REDIRECT_URI_LENGTH ||
    !/^[\x21-\x7e]+$/.test(raw)
  ) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.hash !== "" || raw.includes("#")) {
    return false;
  }
  if (url.username !== "" || url.password !== "") {
    return false;
  }
  if (url.protocol === "https:") {
    return url.hostname !== "";
  }
  return url.protocol === "http:" && LOOPBACK.has(url.hostname);
}

/**
 * Validates a registration request's metadata and stores it under a new
 * client id. Only public clients: whatever authentication method is asked
 * for, the client is told `none`, and proves itself with PKCE.
 * @throws DomainError `invalid_request` naming what is wrong (the caller
 *   answers it as RFC 7591's `invalid_redirect_uri` or
 *   `invalid_client_metadata`).
 */
export async function registerClient(
  kv: KVNamespace,
  metadata: Record<string, unknown>,
): Promise<Registration> {
  const uris = metadata["redirect_uris"];
  if (
    !Array.isArray(uris) ||
    uris.length === 0 ||
    uris.length > MAX_REDIRECT_URIS
  ) {
    throw new DomainError(
      "invalid_request",
      `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URIs`,
    );
  }
  if (!uris.every(isValidRedirectUri)) {
    throw new DomainError(
      "invalid_request",
      `each redirect URI must be an https URL, or http to localhost or 127.0.0.1, without a fragment, of at most ${MAX_REDIRECT_URI_LENGTH} characters`,
    );
  }
  const grantTypes = metadata["grant_types"];
  if (
    grantTypes !== undefined &&
    (!Array.isArray(grantTypes) ||
      !grantTypes.every(
        (type) => type === "authorization_code" || type === "refresh_token",
      ))
  ) {
    throw new DomainError(
      "invalid_request",
      "grant_types may hold only authorization_code and refresh_token",
    );
  }
  const responseTypes = metadata["response_types"];
  if (
    responseTypes !== undefined &&
    (!Array.isArray(responseTypes) ||
      !responseTypes.every((type) => type === "code"))
  ) {
    throw new DomainError(
      "invalid_request",
      "response_types may hold only code",
    );
  }
  const name = metadata["client_name"];
  if (
    name !== undefined &&
    (typeof name !== "string" ||
      name.length > MAX_CLIENT_NAME_LENGTH ||
      !/^[^\p{Cc}\p{Cf}]*$/u.test(name))
  ) {
    throw new DomainError(
      "invalid_request",
      `client_name must be at most ${MAX_CLIENT_NAME_LENGTH} printable characters`,
    );
  }
  const registration: Registration = {
    clientId: `mcp_${randomSecret(16)}`,
    clientName:
      typeof name === "string" && name.trim() !== ""
        ? name.trim()
        : "an unnamed application",
    redirectUris: [...new Set(uris.filter(isValidRedirectUri))],
    createdAt: Date.now(),
  };
  await kv.put(
    `${PREFIX}client:${registration.clientId}`,
    JSON.stringify(registration),
    { expirationTtl: UNUSED_REGISTRATION_TTL_SECONDS },
  );
  return registration;
}

/** A registered client, or null (unknown, malformed or expired). */
export async function registrationOf(
  kv: KVNamespace,
  clientId: string,
): Promise<Registration | null> {
  if (!CLIENT_ID_PATTERN.test(clientId)) {
    return null;
  }
  return kv.get<Registration>(`${PREFIX}client:${clientId}`, {
    type: "json",
  });
}

// Consent forms

/** An authorization request waiting for the human's consent. */
export interface PendingAuthorization {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly state: string | null;
  readonly resource: string;
  /** SHA-256 of the browser's cookie: the form is answered by that browser. */
  readonly browser: string;
  readonly expiresAt: number;
}

/** Stores a pending authorization; returns its form nonce. */
export async function savePending(
  kv: KVNamespace,
  pending: Omit<PendingAuthorization, "expiresAt">,
): Promise<string> {
  const nonce = randomSecret();
  const record: PendingAuthorization = {
    ...pending,
    expiresAt: Date.now() + PENDING_TTL_SECONDS * 1_000,
  };
  await kv.put(
    `${PREFIX}pending:${await sha256Hex(nonce)}`,
    JSON.stringify(record),
    { expirationTtl: PENDING_TTL_SECONDS },
  );
  return nonce;
}

/**
 * Takes a pending authorization by its nonce, once: it is deleted as it
 * is read, so a form is answered at most once (as far as KV allows, N12).
 * Null when unknown, malformed or expired.
 */
export async function takePending(
  kv: KVNamespace,
  nonce: string,
): Promise<PendingAuthorization | null> {
  if (!SECRET_PATTERN.test(nonce)) {
    return null;
  }
  const key = `${PREFIX}pending:${await sha256Hex(nonce)}`;
  const pending = await kv.get<PendingAuthorization>(key, { type: "json" });
  if (pending === null) {
    return null;
  }
  await kv.delete(key);
  return pending.expiresAt > Date.now() ? pending : null;
}

// Grants, codes and tokens

/** What a grant lets its tokens do, and on whose behalf. */
export interface Grant {
  readonly id: string;
  /** The stratadb client whose token authorized it ("default": API_TOKEN). */
  readonly client: string;
  /** That client's creation time; null for "default", which has no record. */
  readonly clientCreatedAt: number | null;
  /** The registered OAuth client it was issued to. */
  readonly oauthClientId: string;
  readonly oauthClientName: string;
  /** The scope as narrowed on the consent page: never wider than the client's. */
  readonly scope: ClientScope;
  /** The resource its tokens are for: this deployment's MCP endpoint URL. */
  readonly resource: string;
  readonly createdAt: number;
}

/** The authorization a code stands for, until it is redeemed. */
interface CodeRecord {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly grant: Omit<Grant, "id" | "createdAt"> | null;
  readonly expiresAt: number;
  /** Once redeemed: the grant it made, revoked if it is presented again. */
  readonly redeemed?: { readonly client: string; readonly grantId: string };
}

/** An access token's record. */
interface AccessRecord {
  readonly client: string;
  readonly grantId: string;
  readonly oauthClientId: string;
  readonly expiresAt: number;
}

/** A refresh token's record. */
interface RefreshRecord {
  readonly client: string;
  readonly grantId: string;
  readonly oauthClientId: string;
  readonly expiresAt: number;
  /** Set when it was exchanged: presenting it again revokes the grant. */
  readonly used: boolean;
}

function grantKey(client: string, grantId: string): string {
  return `${PREFIX}grant:${client}:${grantId}`;
}

/** What a grant's key carries, so a listing needs no reads. */
export interface GrantSummary {
  readonly client: string;
  readonly grantId: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly createdAt: number;
  readonly readOnly: boolean;
  readonly ledger: LedgerAccess;
}

/** Stores an authorization code for a grant; returns the code. */
export async function saveCode(
  kv: KVNamespace,
  record: Omit<CodeRecord, "expiresAt" | "redeemed">,
): Promise<string> {
  const code = randomSecret();
  const stored: CodeRecord = {
    ...record,
    expiresAt: Date.now() + CODE_TTL_SECONDS * 1_000,
  };
  await kv.put(
    `${PREFIX}code:${await sha256Hex(code)}`,
    JSON.stringify(stored),
    {
      expirationTtl: CODE_TTL_SECONDS,
    },
  );
  return code;
}

/** Why a grant request is refused: RFC 6749 section 5.2's codes. */
export type GrantError =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unauthorized_client"
  | "unsupported_grant_type"
  | "invalid_target";

export class OAuthError extends Error {
  constructor(
    readonly code: GrantError,
    readonly description: string,
  ) {
    super(description);
  }
}

/** The tokens a grant request answers (RFC 6749 section 5.1). */
export interface TokenSet {
  readonly access_token: string;
  readonly token_type: "Bearer";
  readonly expires_in: number;
  readonly refresh_token: string;
}

/**
 * Whether the stratadb client a grant acts for still exists as it was
 * when it was granted: deleting the client (or creating it again) revokes
 * every grant it made. Its policy as it stands now when it does, which is
 * what an OAuth caller is held to (budgets, approvals): a grant stores
 * none, so the consent page cannot drop or loosen one. Delegation is
 * always off for an OAuth caller: an OAuth token mints no child token.
 * Null when it does not stand.
 */
async function standingPolicy(
  env: Cloudflare.Env,
  client: string,
  createdAt: number | null,
  beforeLookup?: () => Promise<void>,
): Promise<ClientPolicy | null> {
  if (client === DEFAULT_CLIENT) {
    return createdAt === null ? NO_POLICY : null;
  }
  const record = await clientByName(env, client, beforeLookup);
  return record !== null && record.createdAt === createdAt
    ? { ...record.policy, delegation: false }
    : null;
}

async function issueTokens(kv: KVNamespace, grant: Grant): Promise<TokenSet> {
  const access = `sdbo_${randomSecret()}`;
  const refresh = `sdbr_${randomSecret()}`;
  const now = Date.now();
  const accessRecord: AccessRecord = {
    client: grant.client,
    grantId: grant.id,
    oauthClientId: grant.oauthClientId,
    expiresAt: now + ACCESS_TOKEN_TTL_SECONDS * 1_000,
  };
  const refreshRecord: RefreshRecord = {
    client: grant.client,
    grantId: grant.id,
    oauthClientId: grant.oauthClientId,
    expiresAt: now + REFRESH_TOKEN_TTL_SECONDS * 1_000,
    used: false,
  };
  const summary: GrantSummary = {
    client: grant.client,
    grantId: grant.id,
    clientId: grant.oauthClientId,
    clientName: grant.oauthClientName,
    createdAt: grant.createdAt,
    readOnly: grant.scope.readOnly,
    ledger: grant.scope.ledger,
  };
  const [accessHash, refreshHash] = await Promise.all([
    sha256Hex(access),
    sha256Hex(refresh),
  ]);
  // The grant first: a token whose grant is missing is refused.
  await kv.put(grantKey(grant.client, grant.id), JSON.stringify(grant), {
    expirationTtl: REFRESH_TOKEN_TTL_SECONDS,
    metadata: summary,
  });
  await Promise.all([
    kv.put(`${PREFIX}access:${accessHash}`, JSON.stringify(accessRecord), {
      expirationTtl: ACCESS_TOKEN_TTL_SECONDS,
    }),
    kv.put(`${PREFIX}refresh:${refreshHash}`, JSON.stringify(refreshRecord), {
      expirationTtl: REFRESH_TOKEN_TTL_SECONDS,
    }),
  ]);
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refresh,
  };
}

/** Keeps a registration a grant uses for 90 days from now. */
async function keepRegistration(
  kv: KVNamespace,
  registration: Registration,
): Promise<void> {
  await kv.put(
    `${PREFIX}client:${registration.clientId}`,
    JSON.stringify(registration),
    { expirationTtl: REGISTRATION_TTL_SECONDS },
  );
}

/**
 * The `authorization_code` grant: checks the code (once), the client, the
 * redirect URI, the resource and the PKCE verifier, and that the
 * authorizing stratadb client still stands; then makes the grant and its
 * first tokens. A code presented again revokes the grant it made (RFC
 * 6749 section 4.1.2, OAuth 2.1 section 4.1.3).
 * @throws OAuthError
 */
export async function redeemCode(
  env: Cloudflare.Env,
  kv: KVNamespace,
  request: {
    readonly code: string;
    readonly clientId: string;
    readonly redirectUri: string | null;
    readonly verifier: string;
    readonly resource: string | null;
    readonly expectedResource: string;
  },
): Promise<TokenSet> {
  const refused = (why: string) => new OAuthError("invalid_grant", why);
  if (!SECRET_PATTERN.test(request.code)) {
    throw refused("the code is not valid");
  }
  const key = `${PREFIX}code:${await sha256Hex(request.code)}`;
  const record = await kv.get<CodeRecord>(key, { type: "json" });
  if (record === null) {
    throw refused("the code is not valid, or has expired");
  }
  if (record.redeemed !== undefined || record.grant === null) {
    // A second use: whoever has the code may have tokens too.
    if (record.redeemed !== undefined) {
      await kv.delete(
        grantKey(record.redeemed.client, record.redeemed.grantId),
      );
    }
    throw refused("the code was already used; its tokens are revoked");
  }
  if (record.expiresAt <= Date.now()) {
    throw refused("the code has expired");
  }
  if (record.clientId !== request.clientId) {
    throw refused("the code was issued to another client");
  }
  if (request.redirectUri !== record.redirectUri) {
    throw refused("redirect_uri must be the one the code was requested with");
  }
  if (
    request.resource !== null &&
    request.resource !== request.expectedResource
  ) {
    throw new OAuthError(
      "invalid_target",
      "resource must be this server's /mcp URL",
    );
  }
  if (!(await verifierMatches(request.verifier, record.codeChallenge))) {
    throw refused("code_verifier does not match the code_challenge");
  }
  const grantId = randomSecret(16);
  // Used up before anything is issued: kept a minute as a marker, so that
  // presenting it again revokes the grant.
  const redeemed: CodeRecord = {
    ...record,
    grant: null,
    redeemed: { client: record.grant.client, grantId },
  };
  await kv.put(key, JSON.stringify(redeemed), {
    expirationTtl: CODE_TTL_SECONDS,
  });
  const registration = await registrationOf(kv, request.clientId);
  if (registration === null) {
    throw new OAuthError("invalid_client", "the client is not registered");
  }
  if (
    (await standingPolicy(
      env,
      record.grant.client,
      record.grant.clientCreatedAt,
    )) === null
  ) {
    throw refused("the token that authorized this was revoked");
  }
  const grant: Grant = { ...record.grant, id: grantId, createdAt: Date.now() };
  const tokens = await issueTokens(kv, grant);
  await keepRegistration(kv, registration);
  return tokens;
}

/**
 * The `refresh_token` grant: rotates the refresh token. One presented
 * again after it was exchanged revokes its whole grant (OAuth 2.1 section
 * 4.3.1): one of its holders is not the client.
 * @throws OAuthError
 */
export async function refreshTokens(
  env: Cloudflare.Env,
  kv: KVNamespace,
  request: {
    readonly refreshToken: string;
    readonly clientId: string;
    readonly resource: string | null;
    readonly expectedResource: string;
  },
): Promise<TokenSet> {
  const refused = (why: string) => new OAuthError("invalid_grant", why);
  if (!REFRESH_TOKEN_PATTERN.test(request.refreshToken)) {
    throw refused("the refresh token is not valid");
  }
  const key = `${PREFIX}refresh:${await sha256Hex(request.refreshToken)}`;
  const record = await kv.get<RefreshRecord>(key, { type: "json" });
  if (record === null || record.expiresAt <= Date.now()) {
    throw refused("the refresh token is not valid, or has expired");
  }
  if (record.oauthClientId !== request.clientId) {
    throw refused("the refresh token was issued to another client");
  }
  if (record.used) {
    await kv.delete(grantKey(record.client, record.grantId));
    throw refused("the refresh token was already used; its grant is revoked");
  }
  if (
    request.resource !== null &&
    request.resource !== request.expectedResource
  ) {
    throw new OAuthError(
      "invalid_target",
      "resource must be this server's /mcp URL",
    );
  }
  const grant = await kv.get<Grant>(grantKey(record.client, record.grantId), {
    type: "json",
  });
  if (grant === null) {
    throw refused("the grant was revoked");
  }
  if (
    (await standingPolicy(env, grant.client, grant.clientCreatedAt)) === null
  ) {
    await kv.delete(grantKey(record.client, record.grantId));
    throw refused("the token that authorized this was revoked");
  }
  const used: RefreshRecord = { ...record, used: true };
  await kv.put(key, JSON.stringify(used), {
    expirationTtl: Math.max(
      60,
      Math.ceil((record.expiresAt - Date.now()) / 1_000),
    ),
  });
  const registration = await registrationOf(kv, request.clientId);
  if (registration === null) {
    throw new OAuthError("invalid_client", "the client is not registered");
  }
  const tokens = await issueTokens(kv, grant);
  await keepRegistration(kv, registration);
  return tokens;
}

/**
 * RFC 7009: revokes the grant of an access or refresh token, if it was
 * issued to this client. Unknown tokens are not an error.
 */
export async function revokeToken(
  kv: KVNamespace,
  token: string,
  clientId: string,
): Promise<void> {
  let record: AccessRecord | RefreshRecord | null = null;
  if (ACCESS_TOKEN_PATTERN.test(token)) {
    record = await kv.get<AccessRecord>(
      `${PREFIX}access:${await sha256Hex(token)}`,
      { type: "json" },
    );
  } else if (REFRESH_TOKEN_PATTERN.test(token)) {
    record = await kv.get<RefreshRecord>(
      `${PREFIX}refresh:${await sha256Hex(token)}`,
      { type: "json" },
    );
  }
  if (record !== null && record.oauthClientId === clientId) {
    await kv.delete(grantKey(record.client, record.grantId));
  }
}

/**
 * The client an OAuth access token acts for, and its scope, or null.
 * Only for the request it is meant for: one to `/mcp` of the origin it
 * was issued for (its audience, RFC 8707), so it opens no data route and
 * no other deployment's endpoint. Checks, on every use, that the token
 * has not expired, its grant stands, and the authorizing client too; the
 * client's policy is read then, as it stands (`standingPolicy`).
 */
export async function clientOfOAuthToken(
  env: Cloudflare.Env,
  presented: string,
  requestUrl: string,
  beforeLookup?: () => Promise<void>,
): Promise<{
  readonly name: string;
  readonly scope: ClientScope;
  readonly policy: ClientPolicy;
} | null> {
  if (!ACCESS_TOKEN_PATTERN.test(presented)) {
    return null;
  }
  const url = new URL(requestUrl);
  if (url.pathname !== OAUTH_RESOURCE_PATH) {
    return null;
  }
  await beforeLookup?.();
  const record = await env.CONFIG.get<AccessRecord>(
    `${PREFIX}access:${await sha256Hex(presented)}`,
    { type: "json", cacheTtl: 60 },
  );
  if (record === null || record.expiresAt <= Date.now()) {
    return null;
  }
  const grant = await env.CONFIG.get<Grant>(
    grantKey(record.client, record.grantId),
    { type: "json", cacheTtl: 60 },
  );
  if (
    grant === null ||
    grant.resource !== `${url.origin}${OAUTH_RESOURCE_PATH}`
  ) {
    return null;
  }
  const policy = await standingPolicy(env, grant.client, grant.clientCreatedAt);
  if (policy === null) {
    return null;
  }
  // semguard: -scope-prefixes-validated -- a stored grant's, narrowed and checked by narrowScope when it was granted
  return { name: grant.client, scope: grant.scope, policy };
}

// Narrowing a scope on the consent page

/** What the consent form asks for, as read from it. */
export interface Narrowing {
  readonly readOnly: boolean;
  /** A ledger level, or null to keep the client's. */
  readonly ledger: string | null;
  /** Key prefixes, one per line; empty to keep the client's. */
  readonly keys: readonly string[];
}

/**
 * The scope an OAuth grant gets: the authorizing client's, narrowed as
 * the human asked, never wider. Read-only may only be added; the ledger
 * level only lowered; key prefixes, when given, must each lie under one
 * of the client's (any, for a client with every key), and are checked as
 * a request's prefix is. Account prefixes stay the client's.
 * @throws DomainError `invalid_request` naming what would widen it.
 */
export function narrowScope(base: ClientScope, asked: Narrowing): ClientScope {
  let ledger: LedgerAccess = base.ledger;
  if (asked.ledger !== null && asked.ledger !== "") {
    const level = LEDGER_ACCESS.find((one) => one === asked.ledger);
    if (
      level === undefined ||
      LEDGER_ACCESS.indexOf(level) > LEDGER_ACCESS.indexOf(base.ledger)
    ) {
      throw new DomainError(
        "invalid_request",
        "the ledger access asked for is more than this token has",
      );
    }
    ledger = level;
  }
  const keys = asked.keys.filter((prefix) => prefix !== "");
  if (keys.length > MAX_SCOPE_PREFIXES) {
    throw new DomainError(
      "invalid_request",
      `at most ${MAX_SCOPE_PREFIXES} key prefixes`,
    );
  }
  for (const prefix of keys) {
    validatePrefix(prefix);
  }
  const allowed = base.keys;
  if (
    allowed !== null &&
    !keys.every((prefix) => allowed.some((own) => prefix.startsWith(own)))
  ) {
    throw new DomainError(
      "invalid_request",
      "each key prefix must lie under one of this token's own prefixes",
    );
  }
  return {
    // semguard: -scope-prefixes-validated -- the client's own prefixes, checked by validateScope when it was created, or the ones above
    keys: keys.length === 0 ? base.keys : [...keys],
    ledger,
    accounts: base.accounts,
    readOnly: base.readOnly || asked.readOnly,
  };
}

// Operator views

/** Every grant, or one client's, from the keys' metadata (no reads). */
export async function listGrants(
  kv: KVNamespace,
  client: string | null,
): Promise<GrantSummary[]> {
  if (client !== null && client !== DEFAULT_CLIENT) {
    validateClientName(client);
  }
  const grants: GrantSummary[] = [];
  let cursor: string | undefined;
  do {
    // semguard: -typescript/no-await-in-loop -- each page's cursor comes from the previous page
    const page = await kv.list<GrantSummary>({
      prefix: client === null ? `${PREFIX}grant:` : `${PREFIX}grant:${client}:`,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const key of page.keys) {
      if (key.metadata !== undefined && key.metadata !== null) {
        grants.push(key.metadata);
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor !== undefined);
  return grants;
}

function validateClientName(client: string): void {
  if (!CLIENT_NAME_PATTERN.test(client)) {
    throw new DomainError("invalid_request", "not a client name");
  }
}

/**
 * Revokes one grant of a client, or all of them (`grantId` null). The
 * tokens they issued are refused once KV's caches expire.
 * @returns how many grants were deleted.
 */
export async function revokeGrants(
  kv: KVNamespace,
  client: string,
  grantId: string | null,
): Promise<number> {
  if (client !== DEFAULT_CLIENT) {
    validateClientName(client);
  }
  if (grantId !== null) {
    if (!GRANT_ID_PATTERN.test(grantId)) {
      throw new DomainError("invalid_request", "not a grant id");
    }
    await kv.delete(grantKey(client, grantId));
    return 1;
  }
  const grants = await listGrants(kv, client);
  await Promise.all(
    grants.map((grant) => kv.delete(grantKey(client, grant.grantId))),
  );
  return grants.length;
}
