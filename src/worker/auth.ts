/**
 * Authentication: bearer tokens supplied as Worker secrets (`.dev.vars`
 * locally). `API_TOKEN` opens the data routes; `ADMIN_TOKEN` opens the
 * operator routes below /admin. Each token opens only its own routes.
 *
 * This is deliberately the simplest scheme that keeps the API closed.
 * Every route except /health requires one of the two.
 *
 * Rotation without downtime: set the new value as `API_TOKEN_NEXT` (or
 * `ADMIN_TOKEN_NEXT`), so both are accepted; move every client to it; then
 * make it `API_TOKEN` and delete the `_NEXT` secret.
 *
 * Data routes also accept per-client tokens that an operator creates and
 * revokes at run time (see clients.ts), short-lived child tokens a client
 * mints for a sub-agent (see delegation.ts), and Workers OIDC tokens from
 * a Worker bound to a client (see oidc.ts). The shared `API_TOKEN` counts as
 * the client "default". On `/mcp` alone, and only while the runtime
 * configuration's `oauthEnabled` is on, they also accept OAuth access
 * tokens (oauth.ts) that a holder of a client token or `API_TOKEN`
 * delegated to an MCP client on the consent page (routes/oauth.ts).
 */

import {
  clientOfToken,
  DEFAULT_CLIENT,
  FULL_SCOPE,
  NO_POLICY,
  type ClientPolicy,
  type ClientScope,
  type CredentialKind,
  type Delegation,
} from "./clients";
import { clientOfChildToken } from "./delegation";
import { secretFingerprint } from "../core/credentials";
import { DomainError } from "../core/errors";
import { log } from "../core/log";
import { clientOfOidcToken, looksLikeJwt } from "./oidc";
import { clientOfOAuthToken, looksLikeOAuthToken } from "./oauth";

/** Matches `Authorization: Bearer <token>`. The scheme is case-insensitive. */
const BEARER_PATTERN = /^Bearer +(\S+)$/i;

const encoder = new TextEncoder();

function sha256(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", encoder.encode(text));
}

/**
 * Compares two secrets without leaking, through timing, how many leading
 * characters match.
 *
 * `timingSafeEqual` requires inputs of equal length, and comparing lengths
 * first would itself leak the token's length. Hashing both sides gives two
 * 32-byte values whatever the inputs were, so there is nothing to leak.
 */
async function secretsMatch(
  presented: string,
  expected: string,
): Promise<boolean> {
  const [presentedHash, expectedHash] = await Promise.all([
    sha256(presented),
    sha256(expected),
  ]);
  return crypto.subtle.timingSafeEqual(presentedHash, expectedHash);
}

/**
 * The digests of the deployment's own secrets, per environment object, so
 * that a request hashes only the token it presents. Only finished digests
 * are kept, never the promise of one (see `tokensChecked`). Whether a
 * digest was known takes the same time whatever token was presented.
 */
const secretDigests = new WeakMap<object, Map<string, ArrayBuffer>>();

async function digestOfSecret(
  env: Cloudflare.Env,
  secret: string,
): Promise<ArrayBuffer> {
  let digests = secretDigests.get(env);
  if (digests === undefined) {
    digests = new Map();
    secretDigests.set(env, digests);
  }
  const known = digests.get(secret);
  if (known !== undefined) return known;
  const digest = await sha256(secret);
  digests.set(secret, digest);
  return digest;
}

/**
 * `secretsMatch` for a presented token, hashed once by the caller, and
 * one of the deployment's secrets.
 */
async function matchesSecret(
  env: Cloudflare.Env,
  presentedHash: Promise<ArrayBuffer>,
  expected: string,
): Promise<boolean> {
  const [presented, secret] = await Promise.all([
    presentedHash,
    digestOfSecret(env, expected),
  ]);
  return crypto.subtle.timingSafeEqual(presented, secret);
}

/** Which secret a route is protected by. */
export type TokenScope = "api" | "admin";

/**
 * The secret each scope requires. Data routes and operator routes use
 * different tokens, so that a client application, which only ever needs to
 * read and write data, holds no credential that can rebalance the cluster,
 * change the runtime configuration or restore shards.
 */
function secretFor(
  env: Cloudflare.Env,
  scope: TokenScope,
): {
  name: "ADMIN_TOKEN" | "API_TOKEN";
  value: string | undefined;
  next: string | undefined;
} {
  return scope === "admin"
    ? {
        name: "ADMIN_TOKEN",
        value: env.ADMIN_TOKEN,
        next: env.ADMIN_TOKEN_NEXT,
      }
    : { name: "API_TOKEN", value: env.API_TOKEN, next: env.API_TOKEN_NEXT };
}

/**
 * Whether the data tokens and the admin tokens are all different. One
 * value set as both would open the admin routes to every application
 * holding the data token, so a deployment like that is refused outright.
 * Remembered per environment object once known: the secrets cannot change
 * under it. Only the answer is shared, never the promise of one, so no
 * request waits on a comparison that an ended request started (a promise
 * left behind by a request that has ended can never settle); until one
 * finishes, each request compares for itself.
 */
const tokensChecked = new WeakMap<object, boolean>();

async function tokensAreDistinct(env: Cloudflare.Env): Promise<boolean> {
  const known = tokensChecked.get(env);
  if (known !== undefined) return known;
  const distinct = await compareTokens(env);
  tokensChecked.set(env, distinct);
  return distinct;
}

async function compareTokens(env: Cloudflare.Env): Promise<boolean> {
  const [api, operator] = [secretFor(env, "api"), secretFor(env, "admin")];
  const data = [api.value, api.next].filter(isSet);
  const admin = [operator.value, operator.next].filter(isSet);
  const matches = await Promise.all(
    data.flatMap((one) => admin.map((other) => secretsMatch(one, other))),
  );
  return !matches.includes(true);
}

/**
 * The tokens in `.dev.vars.example`, public in this repository. They are
 * for `npm run dev` alone; a deployment set up with them, as the Deploy to
 * Cloudflare button's form offers them as defaults, would let anyone who
 * reads the repository in.
 */
export const EXAMPLE_TOKENS: readonly string[] = [
  "local-dev-token",
  "local-admin-token",
];

/** Host names a request can carry only on the machine running the Worker. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Whether no secret is one of `EXAMPLE_TOKENS`, compared like a presented
 * token. Remembered per environment object, as in `tokensAreDistinct`.
 */
const examplesChecked = new WeakMap<object, boolean>();

async function noneIsExample(
  secrets: (string | undefined)[],
): Promise<boolean> {
  const matches = await Promise.all(
    secrets
      .filter(isSet)
      .flatMap((one) =>
        EXAMPLE_TOKENS.map((example) => secretsMatch(one, example)),
      ),
  );
  return !matches.includes(true);
}

function isSet(secret: string | undefined): secret is string {
  return secret !== undefined && secret !== "";
}

/**
 * Rejects the request unless it carries the bearer token of `scope`.
 *
 * Fails closed: if that secret is missing from the environment, a data
 * token and an admin token are equal, or (except on a loopback address,
 * for `npm run dev`) a token is one of `EXAMPLE_TOKENS`, every request
 * needing it is refused (503) instead of being let through.
 *
 * `beforeLookup` runs before a client token's record is read from KV (not
 * when it is cached), and may throw to refuse the request instead.
 *
 * `oauth` says whether an OAuth access token may be accepted: the
 * runtime configuration's `oauthEnabled`. Even then one opens only `/mcp`
 * of the origin it was issued for (oauth.ts `clientOfOAuthToken`).
 *
 * @returns the client the token belongs to: "admin" for the admin token,
 *   "default" for `API_TOKEN`, or a client's name; its scope; and which
 *   kind of credential it was.
 * @throws DomainError `unauthorized` for a missing or wrong token.
 * @throws DomainError `unavailable` when the Worker has no such secret, or
 *   a data token equals an admin token.
 */
export async function requireBearerToken(
  request: Request,
  env: Cloudflare.Env,
  scope: TokenScope,
  requestId: string,
  beforeLookup?: () => Promise<void>,
  oauth = false,
): Promise<Caller> {
  const header = request.headers.get("authorization") ?? "";
  const presented = BEARER_PATTERN.exec(header)?.[1];
  return authenticate(
    request,
    env,
    scope,
    requestId,
    presented,
    beforeLookup,
    oauth,
  );
}

/**
 * Checks a data token typed into the OAuth consent page
 * (routes/oauth.ts): `API_TOKEN` (or its `_NEXT`) or a client token, as
 * `requireBearerToken` checks one for a data route, with the same
 * fail-closed checks of the deployment's secrets. Never a delegated
 * credential: an OAuth access token, a child token minted by a client
 * (`sdbt_...`) or a Workers OIDC token is refused, so a delegation is
 * never made from another one.
 * @throws DomainError `unauthorized` or `unavailable`, as requireBearerToken.
 */
export async function requireConsentToken(
  request: Request,
  env: Cloudflare.Env,
  requestId: string,
  presented: string,
): Promise<Caller> {
  return authenticate(
    request,
    env,
    "api",
    requestId,
    presented,
    undefined,
    false,
    false,
  );
}

/** Who a request authenticated as. */
export interface Caller {
  readonly client: string;
  readonly scope: ClientScope;
  readonly auth: CredentialKind;
  readonly policy: ClientPolicy;
  readonly delegation: Delegation | null;
  /** An OAuth access token's grant id; null for any other credential. */
  readonly grantId: string | null;
  /**
   * The creation time of the client record the credential was checked
   * against; null for the shared tokens (and an OAuth grant of
   * API_TOKEN). What a credential derived from this one (an OAuth grant,
   * a minted token, a saga) is bound to: never a record read again by
   * name, which may be a client created again since (found by the
   * security audit).
   */
  readonly clientCreatedAt: number | null;
  /**
   * For `API_TOKEN` (or its `_NEXT`), the fingerprint of the value
   * presented (`secretFingerprint`, src/core/credentials.ts): a saga it
   * starts stops once a rotation retires that value. Null for any other.
   */
  readonly secretFingerprint: string | null;
}

async function authenticate(
  request: Request,
  env: Cloudflare.Env,
  scope: TokenScope,
  requestId: string,
  presented: string | undefined,
  beforeLookup: (() => Promise<void>) | undefined,
  oauth: boolean,
  delegatedAllowed = true,
): Promise<Caller> {
  const secret = secretFor(env, scope);
  const name: "ADMIN_TOKEN" | "API_TOKEN" = secret.name;
  const { value: expected, next } = secret;
  if (!expected) {
    log("error", `${name} secret is not configured`, { requestId });
    throw new DomainError("unavailable", "authentication is not configured");
  }
  if (!(await tokensAreDistinct(env))) {
    // The values are never logged.
    log(
      "error",
      "a data token and an admin token have the same value; every request is refused until they differ",
      { requestId },
    );
    throw new DomainError("unavailable", "authentication is misconfigured");
  }
  // A request to a loopback address, as `npm run dev` serves them, may use
  // the example tokens. On Cloudflare a request is routed by its host name,
  // which is then the deployment's own; only a service binding's caller,
  // trusted as much as the admin token, could send another.
  const loopback = LOOPBACK_HOSTS.has(new URL(request.url).hostname);
  let noExample = examplesChecked.get(env);
  if (!loopback && noExample === undefined) {
    const [api, admin] = [secretFor(env, "api"), secretFor(env, "admin")];
    noExample = await noneIsExample([
      api.value,
      api.next,
      admin.value,
      admin.next,
    ]);
    examplesChecked.set(env, noExample);
  }
  if (!loopback && !noExample) {
    log(
      "error",
      "a token is a public example value from .dev.vars.example; every request is refused until it is replaced",
      { requestId },
    );
    throw new DomainError("unavailable", "authentication is misconfigured");
  }
  // All comparisons always run, so timing does not tell which matched. A
  // token shaped like a JWT is checked as a Workers OIDC token too (data
  // routes only): no client token has that shape (`sdb_...`, no dots).
  // One shaped like an OAuth access token (`sdbo_...`, which no client
  // token is either) is checked as one, when OAuth is on. A child token
  // (`sdbt_...`) matches neither a client token's pattern nor a JWT's, so
  // at most one of the lookups below finds anything. `delegatedAllowed`
  // false (the consent page) looks up neither a JWT nor a child token.
  const oidc =
    delegatedAllowed && presented !== undefined && looksLikeJwt(presented);
  const delegated =
    oauth && presented !== undefined && looksLikeOAuthToken(presented);
  // The presented token is hashed once, for both of the secrets.
  const presentedHash = presented === undefined ? undefined : sha256(presented);
  const [current, upcoming, client, child] =
    presented === undefined || presentedHash === undefined
      ? [false, false, null, null]
      : await Promise.all([
          matchesSecret(env, presentedHash, expected),
          next
            ? matchesSecret(env, presentedHash, next)
            : Promise.resolve(false),
          scope === "api"
            ? oidc
              ? clientOfOidcToken(env, presented, requestId, beforeLookup)
              : delegated
                ? clientOfOAuthToken(env, presented, request.url, beforeLookup)
                : clientOfToken(env, presented, beforeLookup)
            : Promise.resolve(null),
          scope === "api"
            ? delegatedAllowed
              ? clientOfChildToken(env, presented, beforeLookup)
              : Promise.resolve(null)
            : Promise.resolve(null),
        ]);
  if (current || upcoming) {
    return {
      client: scope === "admin" ? "admin" : DEFAULT_CLIENT,
      scope: FULL_SCOPE,
      auth: scope === "admin" ? "admin-token" : "api-token",
      policy: NO_POLICY,
      delegation: null,
      grantId: null,
      clientCreatedAt: null,
      secretFingerprint:
        scope === "api" && presented !== undefined
          ? await secretFingerprint(presented)
          : null,
    };
  }
  if (client !== null) {
    return {
      client: client.name,
      scope: client.scope,
      auth: oidc ? "oidc" : delegated ? "oauth" : "client-token",
      policy: client.policy,
      delegation: null,
      grantId: "grantId" in client ? (client.grantId as string) : null,
      clientCreatedAt: client.createdAt,
      secretFingerprint: null,
    };
  }
  if (child !== null) {
    return {
      client: child.name,
      scope: child.scope,
      auth: "delegated-token",
      policy: child.policy,
      delegation: child.delegation,
      grantId: null,
      clientCreatedAt: child.createdAt,
      secretFingerprint: null,
    };
  }
  throw new DomainError(
    "unauthorized",
    "a valid bearer token is required in the Authorization header",
  );
}
