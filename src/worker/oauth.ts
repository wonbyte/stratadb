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
 * Where it is kept, every secret only as its SHA-256 (I41). In the
 * CONFIG namespace, under `oauth:`, what is neither single-use nor tied to
 * a stratadb client yet:
 *
 *   oauth:client:<client_id>             a registered client (RFC 7591):
 *                                        its name and redirect URIs; kept a
 *                                        day until a grant uses it, then
 *                                        90 days from its latest token
 *   oauth:pending:<sha256 of nonce>      a consent form shown, bound to
 *                                        its authorization request and to
 *                                        the browser's cookie (10 minutes)
 *
 * In the authorizing stratadb client's Budget object
 * (src/budget/oauth-records.ts), whose name every code and token carries
 * (`sdbc_<client>_...`, `sdbo_<client>_...`, `sdbr_<client>_...`): its
 * authorization codes (60 s, then 10 minutes as a marker of their use),
 * its grants (30 days from their latest refresh) and their access (1
 * hour) and refresh tokens (30 days). Each step there is one synchronous
 * transaction: a code is redeemed exactly once, a refresh token rotates
 * exactly once, a reuse of either revokes the grant and all its tokens in
 * the same step (I47), and an access token is checked against its grant
 * on every use, so revoking a grant (or deleting the client, which
 * revokes its grants) is seen by the next request (I48).
 *
 * Legacy records: codes, grants and tokens issued before the records
 * moved (`oauth:code:`, `oauth:grant:`, `oauth:access:`, `oauth:refresh:`
 * in KV, codes and tokens without a client name) are honoured until they
 * expire (an hour for access tokens); a legacy refresh token's next use
 * moves its grant into the object. Until then they keep KV's weaknesses
 * (N12). The legacy paths go in a later release.
 *
 * A token is looked up by its digest: timing can at most tell which
 * digests exist, which says nothing about any token (a 256-bit random
 * value), so there is no secret to compare in constant time; PKCE
 * challenges are compared as digests in constant time. A code or token
 * naming a client that does not exist reaches no object.
 *
 * Revocation also follows the client: each grant checks that the client
 * still exists with the creation time it was granted under, so a client
 * created again under the name is not covered.
 */

import { budgetFor, budgetName, type Budget } from "../budget/budget";
import type { OAuthRefusal, TokensToIssue } from "../budget/oauth-records";
import { bindingOf, namesClient, sameClient } from "../core/client-id";
import { digestsEqual, sha256Hex } from "../core/digest";
import { DomainError } from "../core/errors";
import { withRetry } from "../core/retry";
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
  /**
   * That client's id (src/core/client-id.ts); null for "default", which
   * has no record. Absent from a grant made before ids, which is bound by
   * `clientCreatedAt`, as before ids.
   */
  readonly clientId?: string | null;
  /**
   * That client's creation time; null for "default". Kept for the
   * release before ids (expand-then-contract).
   */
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

/** A grant as a code carries it, before it is redeemed. */
type GrantDraft = Omit<Grant, "id" | "createdAt">;

/**
 * A code, an access token and a refresh token name the stratadb client
 * whose object holds them: `sdbc_` / `sdbo_` / `sdbr_`, the client's
 * name, `_`, and 32 random bytes. The name is not a secret (it is the
 * client's, which whoami shows); the random part is. A legacy one (from
 * before the records moved to the object: a bare secret, `sdbo_` or
 * `sdbr_` and a secret) is checked against KV until it expires.
 */
const CODE_PATTERN = /^sdbc_([a-z0-9][a-z0-9-]{0,31})_[A-Za-z0-9_-]{43}$/;
const ACCESS_TOKEN_PATTERN =
  /^sdbo_([a-z0-9][a-z0-9-]{0,31})_[A-Za-z0-9_-]{43}$/;
const REFRESH_TOKEN_PATTERN =
  /^sdbr_([a-z0-9][a-z0-9-]{0,31})_[A-Za-z0-9_-]{43}$/;
const LEGACY_ACCESS_TOKEN_PATTERN = /^sdbo_[A-Za-z0-9_-]{43}$/;
const LEGACY_REFRESH_TOKEN_PATTERN = /^sdbr_[A-Za-z0-9_-]{43}$/;

/** Whether a bearer token has an access token's shape (no lookup). */
export function looksLikeOAuthToken(presented: string): boolean {
  return (
    ACCESS_TOKEN_PATTERN.test(presented) ||
    LEGACY_ACCESS_TOKEN_PATTERN.test(presented)
  );
}

/** The client a code or token names, or null when it is not one. */
function clientNamed(pattern: RegExp, presented: string): string | null {
  return presented.match(pattern)?.[1] ?? null;
}

/** The object holding a client's OAuth records. */
function recordsOf(
  env: Cloudflare.Env,
  client: string,
): DurableObjectStub<Budget> {
  return budgetFor(env, budgetName(client));
}

/** The authorization a code stands for, until it is redeemed (legacy, KV). */
interface CodeRecord {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly grant: GrantDraft | null;
  readonly expiresAt: number;
  /** Once redeemed: the grant it made, revoked if it is presented again. */
  readonly redeemed?: { readonly client: string; readonly grantId: string };
}

/** An access token's record (legacy, KV). */
interface AccessRecord {
  readonly client: string;
  readonly grantId: string;
  readonly oauthClientId: string;
  readonly expiresAt: number;
}

/** A refresh token's record (legacy, KV). */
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

/** What an operator's listing shows of a grant: never a token. */
export interface GrantSummary {
  readonly client: string;
  readonly grantId: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly createdAt: number;
  readonly readOnly: boolean;
  readonly ledger: LedgerAccess;
  /**
   * When one of its access tokens was last used, to the minute; null when
   * none has been, or for a grant from before the records moved.
   */
  readonly lastUsedAt: number | null;
}

function summaryOf(grant: Grant, lastUsedAt: number | null): GrantSummary {
  return {
    lastUsedAt,
    client: grant.client,
    grantId: grant.id,
    clientId: grant.oauthClientId,
    clientName: grant.oauthClientName,
    createdAt: grant.createdAt,
    readOnly: grant.scope.readOnly,
    ledger: grant.scope.ledger,
  };
}

/**
 * Stores an authorization code in the authorizing client's object;
 * returns the code. Sent once: a code is new each time.
 */
export async function saveCode(
  env: Cloudflare.Env,
  record: {
    readonly clientId: string;
    readonly redirectUri: string;
    readonly codeChallenge: string;
    readonly grant: GrantDraft;
  },
): Promise<string> {
  const code = `sdbc_${record.grant.client}_${randomSecret()}`;
  // The operator's listing of every grant asks only the objects marked
  // here, so it reaches no client that never had OAuth.
  await markHolder(env.CONFIG, record.grant.client);
  await recordsOf(env, record.grant.client).oauthSaveCode({
    hash: await sha256Hex(code),
    oauthClientId: record.clientId,
    redirectUri: record.redirectUri,
    challenge: record.codeChallenge,
    grant: JSON.stringify(record.grant),
    expiresAt: Date.now() + CODE_TTL_SECONDS * 1_000,
  });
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
 * With it, the record's id and creation time (null for "default"), which
 * what the caller does binds itself to. Null when it does not stand.
 */
async function standingPolicy(
  env: Cloudflare.Env,
  grant: Pick<Grant, "client" | "clientId" | "clientCreatedAt">,
  beforeLookup?: () => Promise<void>,
): Promise<{
  readonly policy: ClientPolicy;
  readonly id: string | null;
  readonly createdAt: number | null;
} | null> {
  const bound = bindingOf(grant.clientId, grant.clientCreatedAt);
  if (grant.client === DEFAULT_CLIENT) {
    return namesClient(bound)
      ? null
      : { policy: NO_POLICY, id: null, createdAt: null };
  }
  const record = await clientByName(env, grant.client, beforeLookup);
  return record !== null && sameClient(bound, record)
    ? {
        policy: { ...record.policy, delegation: false },
        id: record.id,
        createdAt: record.createdAt,
      }
    : null;
}

/**
 * Whether a client of that name exists now ("default" always does), so
 * that a code or token naming a made-up client reaches no object (none is
 * made for it).
 */
async function clientExists(
  env: Cloudflare.Env,
  client: string,
): Promise<boolean> {
  return (
    client === DEFAULT_CLIENT || (await clientByName(env, client)) !== null
  );
}

/** New tokens for a client, and what its object stores of them. */
async function newTokens(client: string): Promise<{
  readonly set: TokenSet;
  readonly issue: TokensToIssue;
}> {
  const access = `sdbo_${client}_${randomSecret()}`;
  const refresh = `sdbr_${client}_${randomSecret()}`;
  const now = Date.now();
  const [accessHash, refreshHash] = await Promise.all([
    sha256Hex(access),
    sha256Hex(refresh),
  ]);
  return {
    set: {
      access_token: access,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refresh,
    },
    issue: {
      accessHash,
      refreshHash,
      accessExpiresAt: now + ACCESS_TOKEN_TTL_SECONDS * 1_000,
      refreshExpiresAt: now + REFRESH_TOKEN_TTL_SECONDS * 1_000,
    },
  };
}

/** Stores a grant made from a legacy record in its client's object. */
async function issueTokens(
  env: Cloudflare.Env,
  grant: Grant,
): Promise<TokenSet> {
  const tokens = await newTokens(grant.client);
  await markHolder(env.CONFIG, grant.client);
  await recordsOf(env, grant.client).oauthImportGrant({
    grantId: grant.id,
    oauthClientId: grant.oauthClientId,
    record: JSON.stringify(grant),
    tokens: tokens.issue,
  });
  return tokens.set;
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

function refusedGrant(why: string): OAuthError {
  return new OAuthError("invalid_grant", why);
}

function wrongResource(): OAuthError {
  return new OAuthError(
    "invalid_target",
    "resource must be this server's /mcp URL",
  );
}

const CODE_REFUSALS: Readonly<Record<OAuthRefusal, string>> = {
  invalid: "the code is not valid, or has expired",
  expired: "the code has expired",
  client: "the code was issued to another client",
  redirect: "redirect_uri must be the one the code was requested with",
  verifier: "code_verifier does not match the code_challenge",
  reused: "the code was already used; its tokens are revoked",
  revoked: "the token that authorized this was revoked",
};

const REFRESH_REFUSALS: Readonly<Record<OAuthRefusal, string>> = {
  invalid: "the refresh token is not valid, or has expired",
  expired: "the refresh token is not valid, or has expired",
  client: "the refresh token was issued to another client",
  redirect: "the refresh token is not valid",
  verifier: "the refresh token is not valid",
  reused: "the refresh token was already used; its grant is revoked",
  revoked: "the grant was revoked",
};

/**
 * After a step made or rotated a grant: refuses it, revoking it, unless
 * the authorizing client still stands as it was and the OAuth client is
 * still registered; then keeps the registration.
 */
async function checkIssued(
  env: Cloudflare.Env,
  kv: KVNamespace,
  grant: Grant,
  clientId: string,
): Promise<void> {
  if ((await standingPolicy(env, grant)) === null) {
    await revokeGrants(env, grant.client, grant.id);
    throw refusedGrant("the token that authorized this was revoked");
  }
  const registration = await registrationOf(kv, clientId);
  if (registration === null) {
    await revokeGrants(env, grant.client, grant.id);
    throw new OAuthError("invalid_client", "the client is not registered");
  }
  await keepRegistration(kv, registration);
}

/**
 * The `authorization_code` grant: checks the code, the client, the
 * redirect URI, the resource and the PKCE verifier, and that the
 * authorizing stratadb client still stands; then makes the grant and its
 * first tokens. In the client's object, in one step: a code is redeemed
 * exactly once, and one presented again revokes the grant it made (RFC
 * 6749 section 4.1.2, OAuth 2.1 section 4.1.3; THREAT-MODEL.md, I47).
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
  if (SECRET_PATTERN.test(request.code)) {
    return legacyRedeemCode(env, kv, request);
  }
  const client = clientNamed(CODE_PATTERN, request.code);
  if (client === null) {
    throw refusedGrant("the code is not valid");
  }
  if (
    request.resource !== null &&
    request.resource !== request.expectedResource
  ) {
    throw wrongResource();
  }
  if (!(await clientExists(env, client))) {
    throw refusedGrant("the token that authorized this was revoked");
  }
  const challenge = VERIFIER_PATTERN.test(request.verifier)
    ? await pkceChallenge(request.verifier)
    : null;
  const tokens = await newTokens(client);
  const step = await recordsOf(env, client).oauthRedeemCode({
    hash: await sha256Hex(request.code),
    oauthClientId: request.clientId,
    redirectUri: request.redirectUri,
    challenge,
    grantId: randomSecret(16),
    tokens: tokens.issue,
  });
  if (!step.ok) {
    // A reuse revoked the grant: this isolate forgets it at once.
    clearGrantCache();
    throw refusedGrant(CODE_REFUSALS[step.refusal]);
  }
  await checkIssued(env, kv, JSON.parse(step.grant) as Grant, request.clientId);
  return tokens.set;
}

/** `redeemCode` of a code from before the records moved (KV, N12). */
async function legacyRedeemCode(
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
  const key = `${PREFIX}code:${await sha256Hex(request.code)}`;
  const record = await kv.get<CodeRecord>(key, { type: "json" });
  if (record === null) {
    throw refusedGrant("the code is not valid, or has expired");
  }
  if (record.redeemed !== undefined || record.grant === null) {
    if (record.redeemed !== undefined) {
      await revokeGrants(env, record.redeemed.client, record.redeemed.grantId);
    }
    throw refusedGrant("the code was already used; its tokens are revoked");
  }
  if (record.expiresAt <= Date.now()) {
    throw refusedGrant("the code has expired");
  }
  if (record.clientId !== request.clientId) {
    throw refusedGrant("the code was issued to another client");
  }
  if (request.redirectUri !== record.redirectUri) {
    throw refusedGrant(
      "redirect_uri must be the one the code was requested with",
    );
  }
  if (
    request.resource !== null &&
    request.resource !== request.expectedResource
  ) {
    throw wrongResource();
  }
  if (!(await verifierMatches(request.verifier, record.codeChallenge))) {
    throw refusedGrant("code_verifier does not match the code_challenge");
  }
  const grantId = randomSecret(16);
  const redeemed: CodeRecord = {
    ...record,
    grant: null,
    redeemed: { client: record.grant.client, grantId },
  };
  await kv.put(key, JSON.stringify(redeemed), {
    expirationTtl: CODE_TTL_SECONDS,
  });
  if (!(await clientExists(env, record.grant.client))) {
    throw refusedGrant("the token that authorized this was revoked");
  }
  const grant: Grant = { ...record.grant, id: grantId, createdAt: Date.now() };
  const tokens = await issueTokens(env, grant);
  await checkIssued(env, kv, grant, request.clientId);
  return tokens;
}

/**
 * The `refresh_token` grant: rotates the refresh token, exactly once, in
 * the client's object. One presented again after it was exchanged revokes
 * its whole grant, in the same step (OAuth 2.1 section 4.3.1; I47): one of
 * its holders is not the client.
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
  if (LEGACY_REFRESH_TOKEN_PATTERN.test(request.refreshToken)) {
    return legacyRefreshTokens(env, kv, request);
  }
  const client = clientNamed(REFRESH_TOKEN_PATTERN, request.refreshToken);
  if (client === null) {
    throw refusedGrant("the refresh token is not valid");
  }
  if (
    request.resource !== null &&
    request.resource !== request.expectedResource
  ) {
    throw wrongResource();
  }
  if (!(await clientExists(env, client))) {
    throw refusedGrant("the token that authorized this was revoked");
  }
  const tokens = await newTokens(client);
  const step = await recordsOf(env, client).oauthRefresh({
    hash: await sha256Hex(request.refreshToken),
    oauthClientId: request.clientId,
    tokens: tokens.issue,
  });
  if (!step.ok) {
    clearGrantCache();
    throw refusedGrant(REFRESH_REFUSALS[step.refusal]);
  }
  await checkIssued(env, kv, JSON.parse(step.grant) as Grant, request.clientId);
  return tokens.set;
}

/**
 * `refreshTokens` of a refresh token from before the records moved (KV,
 * N12): its grant moves into the client's object, under its id, with the
 * new tokens, and its KV record is deleted (so its older access tokens
 * stop). A reuse of it revokes the grant wherever it now is.
 */
async function legacyRefreshTokens(
  env: Cloudflare.Env,
  kv: KVNamespace,
  request: {
    readonly refreshToken: string;
    readonly clientId: string;
    readonly resource: string | null;
    readonly expectedResource: string;
  },
): Promise<TokenSet> {
  const key = `${PREFIX}refresh:${await sha256Hex(request.refreshToken)}`;
  const record = await kv.get<RefreshRecord>(key, { type: "json" });
  if (record === null || record.expiresAt <= Date.now()) {
    throw refusedGrant("the refresh token is not valid, or has expired");
  }
  if (record.oauthClientId !== request.clientId) {
    throw refusedGrant("the refresh token was issued to another client");
  }
  if (record.used) {
    await revokeGrants(env, record.client, record.grantId);
    throw refusedGrant(
      "the refresh token was already used; its grant is revoked",
    );
  }
  if (
    request.resource !== null &&
    request.resource !== request.expectedResource
  ) {
    throw wrongResource();
  }
  const grant = await kv.get<Grant>(grantKey(record.client, record.grantId), {
    type: "json",
  });
  if (grant === null) {
    throw refusedGrant("the grant was revoked");
  }
  const used: RefreshRecord = { ...record, used: true };
  await kv.put(key, JSON.stringify(used), {
    expirationTtl: Math.max(
      60,
      Math.ceil((record.expiresAt - Date.now()) / 1_000),
    ),
  });
  if (!(await clientExists(env, grant.client))) {
    await kv.delete(grantKey(record.client, record.grantId));
    throw refusedGrant("the token that authorized this was revoked");
  }
  const tokens = await issueTokens(env, grant);
  await kv.delete(grantKey(record.client, record.grantId));
  await checkIssued(env, kv, grant, request.clientId);
  return tokens;
}

/**
 * RFC 7009: revokes the grant of an access or refresh token, if it was
 * issued to this client. Unknown tokens are not an error.
 */
export async function revokeToken(
  env: Cloudflare.Env,
  kv: KVNamespace,
  token: string,
  clientId: string,
): Promise<void> {
  const client =
    clientNamed(ACCESS_TOKEN_PATTERN, token) ??
    clientNamed(REFRESH_TOKEN_PATTERN, token);
  if (client !== null) {
    if (await clientExists(env, client)) {
      await recordsOf(env, client).oauthRevokeToken(
        await sha256Hex(token),
        clientId,
      );
      clearGrantCache();
    }
    return;
  }
  let record: AccessRecord | RefreshRecord | null = null;
  if (LEGACY_ACCESS_TOKEN_PATTERN.test(token)) {
    record = await kv.get<AccessRecord>(
      `${PREFIX}access:${await sha256Hex(token)}`,
      { type: "json" },
    );
  } else if (LEGACY_REFRESH_TOKEN_PATTERN.test(token)) {
    record = await kv.get<RefreshRecord>(
      `${PREFIX}refresh:${await sha256Hex(token)}`,
      { type: "json" },
    );
  }
  if (record !== null && record.oauthClientId === clientId) {
    await revokeGrants(env, record.client, record.grantId);
  }
}

/** Who an OAuth access token acts for. */
export interface OAuthCaller {
  readonly name: string;
  readonly scope: ClientScope;
  readonly policy: ClientPolicy;
  /** Its grant's id (not a secret), for the activity log. */
  readonly grantId: string;
  /** The authorizing client's record's id; null for API_TOKEN. */
  readonly id: string | null;
  /** That record's creation time; null for API_TOKEN. */
  readonly createdAt: number | null;
}

/**
 * The client an OAuth access token acts for, and its scope, or null.
 * Only for the request it is meant for: one to `/mcp` of the origin it
 * was issued for (its audience, RFC 8707), so it opens no data route and
 * no other deployment's endpoint. Checks, on every use, in the client's
 * object, that the token has not expired and its grant stands (so a
 * revocation is seen by the next request, I48), and that the authorizing
 * client does too; the client's policy is read then, as it stands
 * (`standingPolicy`).
 */
export async function clientOfOAuthToken(
  env: Cloudflare.Env,
  presented: string,
  requestUrl: string,
  beforeLookup?: () => Promise<void>,
): Promise<OAuthCaller | null> {
  if (!looksLikeOAuthToken(presented)) {
    return null;
  }
  const url = new URL(requestUrl);
  if (url.pathname !== OAUTH_RESOURCE_PATH) {
    return null;
  }
  // The failed-auth throttle only before a lookup: a token whose grant
  // this isolate found standing just now is answered without one, as a
  // known client's is (clients.ts readRecord), so guessers sharing its
  // address cannot lock it out (found by the security audit).
  const grant = LEGACY_ACCESS_TOKEN_PATTERN.test(presented)
    ? (await beforeLookup?.(), await legacyGrantOfAccess(env, presented))
    : await grantOfAccess(env, presented, beforeLookup);
  if (
    grant === null ||
    grant.resource !== `${url.origin}${OAUTH_RESOURCE_PATH}`
  ) {
    return null;
  }
  const standing = await standingPolicy(env, grant);
  if (standing === null) {
    return null;
  }
  return {
    name: grant.client,
    // semguard: -scope-prefixes-validated -- a stored grant's, narrowed and checked by narrowScope when it was granted
    scope: grant.scope,
    policy: standing.policy,
    grantId: grant.id,
    id: standing.id,
    createdAt: standing.createdAt,
  };
}

/** How long an isolate trusts a token's grant found standing, in ms. */
export const GRANT_CACHE_MS = 10_000;
/** Most access tokens one isolate remembers. */
const MAX_CACHED_GRANTS = 1_000;

/**
 * Per isolate: access tokens (by digest) whose grant stood, and till when
 * that answer is trusted. Only positive answers: an unknown or revoked
 * token is asked again each time. So a revocation is seen by every
 * isolate within `GRANT_CACHE_MS` (I48), and an access token's own
 * expiry within that too.
 */
const grantAnswers = new Map<
  string,
  { readonly grant: Grant; readonly fresh: number }
>();

/** For tests, and after a revocation here: forget the remembered grants. */
export function clearGrantCache(): void {
  grantAnswers.clear();
}

async function grantOfAccess(
  env: Cloudflare.Env,
  presented: string,
  beforeLookup: (() => Promise<void>) | undefined,
): Promise<Grant | null> {
  const client = clientNamed(ACCESS_TOKEN_PATTERN, presented);
  if (client === null) {
    await beforeLookup?.();
    return null;
  }
  const hash = await sha256Hex(presented);
  const known = grantAnswers.get(hash);
  if (known !== undefined && known.fresh > Date.now()) {
    return known.grant;
  }
  await beforeLookup?.();
  if (!(await clientExists(env, client))) {
    return null;
  }
  const stub = recordsOf(env, client);
  const record = await withRetry(() => stub.oauthAccess(hash));
  if (record === null) {
    grantAnswers.delete(hash);
    return null;
  }
  const grant = JSON.parse(record) as Grant;
  grantAnswers.delete(hash);
  if (grantAnswers.size >= MAX_CACHED_GRANTS) {
    const oldest = grantAnswers.keys().next().value;
    if (oldest !== undefined) {
      grantAnswers.delete(oldest);
    }
  }
  grantAnswers.set(hash, { grant, fresh: Date.now() + GRANT_CACHE_MS });
  return grant;
}

const HOLDER_PREFIX = `${PREFIX}holder:`;

/** Marks a client's object as holding OAuth records (KV, no expiry). */
async function markHolder(kv: KVNamespace, client: string): Promise<void> {
  if ((await kv.get(`${HOLDER_PREFIX}${client}`)) === null) {
    await kv.put(`${HOLDER_PREFIX}${client}`, "1");
  }
}

/** An access token from before the records moved (KV, N12). */
async function legacyGrantOfAccess(
  env: Cloudflare.Env,
  presented: string,
): Promise<Grant | null> {
  const record = await env.CONFIG.get<AccessRecord>(
    `${PREFIX}access:${await sha256Hex(presented)}`,
    { type: "json", cacheTtl: 60 },
  );
  if (record === null || record.expiresAt <= Date.now()) {
    return null;
  }
  return env.CONFIG.get<Grant>(grantKey(record.client, record.grantId), {
    type: "json",
    cacheTtl: 60,
  });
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

/** How many clients' objects one page of the listing of every grant asks. */
export const GRANTS_PAGE_CLIENTS = 50;

/** One page of the operator's listing of grants. */
export interface GrantsPage {
  readonly grants: GrantSummary[];
  /** Pass back as `cursor` for the next clients; null at the end. */
  readonly cursor: string | null;
}

/**
 * One client's grants (`client` named: from its object, which a read
 * creates nothing in, and the legacy ones still in KV), or a page of
 * every client's: the objects of at most `GRANTS_PAGE_CLIENTS` clients
 * marked as holding OAuth records (`markHolder`), so that no client that
 * never had OAuth is reached; the legacy grants with the first page.
 */
export async function listGrants(
  env: Cloudflare.Env,
  client: string | null,
  cursor: string | null = null,
): Promise<GrantsPage> {
  if (client !== null) {
    if (client !== DEFAULT_CLIENT) {
      validateClientName(client);
    }
    const stub = recordsOf(env, client);
    const stored = await withRetry(() => stub.oauthGrants());
    return {
      grants: [
        ...stored.map((one) =>
          summaryOf(JSON.parse(one.record) as Grant, one.lastUsedAt),
        ),
        ...(await legacyGrants(env.CONFIG, client)),
      ],
      cursor: null,
    };
  }
  const page = await env.CONFIG.list({
    prefix: HOLDER_PREFIX,
    limit: GRANTS_PAGE_CLIENTS,
    ...(cursor === null ? {} : { cursor }),
  });
  const names = page.keys.map((key) => key.name.slice(HOLDER_PREFIX.length));
  const records = await Promise.all(
    names.map((name) => {
      const stub = recordsOf(env, name);
      return withRetry(() => stub.oauthGrants());
    }),
  );
  const grants = records
    .flat()
    .map((one) => summaryOf(JSON.parse(one.record) as Grant, one.lastUsedAt));
  return {
    grants:
      cursor === null
        ? [...grants, ...(await legacyGrants(env.CONFIG, null))]
        : grants,
    cursor: page.list_complete ? null : page.cursor,
  };
}

/** The grants still in KV, from before the records moved. */
async function legacyGrants(
  kv: KVNamespace,
  client: string | null,
): Promise<GrantSummary[]> {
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
        grants.push({ ...key.metadata, lastUsedAt: null });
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
 * Revokes one grant of a client, or all of them (`grantId` null), in the
 * client's object: the tokens they issued are refused by the next request
 * (I48). A legacy grant still in KV is deleted too, and refused once KV's
 * caches expire.
 * @returns how many grants were deleted.
 */
export async function revokeGrants(
  env: Cloudflare.Env,
  client: string,
  grantId: string | null,
): Promise<number> {
  if (client !== DEFAULT_CLIENT) {
    validateClientName(client);
  }
  if (grantId !== null && !GRANT_ID_PATTERN.test(grantId)) {
    throw new DomainError("invalid_request", "not a grant id");
  }
  const stub = recordsOf(env, client);
  const inObject = await withRetry(() => stub.oauthRevokeGrants(grantId));
  // This isolate sees it at once; the others within GRANT_CACHE_MS.
  clearGrantCache();
  const kv = env.CONFIG;
  if (grantId === null) {
    await kv.delete(`${HOLDER_PREFIX}${client}`);
  }
  if (grantId !== null) {
    const legacy = await kv.get(grantKey(client, grantId));
    if (legacy !== null) {
      await kv.delete(grantKey(client, grantId));
    }
    return Math.max(inObject, legacy === null ? 0 : 1);
  }
  const legacy = await legacyGrants(kv, client);
  await Promise.all(
    legacy.map((grant) => kv.delete(grantKey(client, grant.grantId))),
  );
  return inObject + legacy.length;
}
