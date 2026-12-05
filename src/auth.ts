/**
 * Authentication: bearer tokens supplied as Wrangler secrets (`.dev.vars`
 * locally). `API_TOKEN` opens the data routes; `ADMIN_TOKEN` opens the
 * operator routes below /admin. Each token opens only its own routes.
 *
 * This is deliberately the simplest scheme that keeps the API closed.
 * Every route except /health requires one of the two.
 *
 * Rotation without downtime: set the new value as `API_TOKEN_NEXT` (or
 * `ADMIN_TOKEN_NEXT`), so both are accepted; move every client to it; then
 * make it `API_TOKEN` and delete the `_NEXT` secret.
 */

import { DomainError } from "./errors";
import { log } from "./log";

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
  name: string;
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
 * Rejects the request unless it carries the bearer token of `scope`.
 *
 * Fails closed: if that secret is missing from the environment, every
 * request needing it is refused (503) instead of being let through.
 *
 * @throws DomainError `unauthorized` for a missing or wrong token.
 * @throws DomainError `unavailable` when the Worker has no such secret.
 */
export async function requireBearerToken(
  request: Request,
  env: Cloudflare.Env,
  scope: TokenScope,
  requestId: string,
): Promise<void> {
  const { name, value: expected, next } = secretFor(env, scope);
  if (!expected) {
    log("error", `${name} secret is not configured`, { requestId });
    throw new DomainError("unavailable", "authentication is not configured");
  }
  const header = request.headers.get("authorization") ?? "";
  const presented = BEARER_PATTERN.exec(header)?.[1];
  // Both comparisons always run, so timing does not tell which matched.
  const [current, upcoming] =
    presented === undefined
      ? [false, false]
      : await Promise.all([
          secretsMatch(presented, expected),
          next ? secretsMatch(presented, next) : Promise.resolve(false),
        ]);
  if (!current && !upcoming) {
    throw new DomainError(
      "unauthorized",
      "a valid bearer token is required in the Authorization header",
    );
  }
}
