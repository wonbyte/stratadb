/**
 * Authentication: one shared bearer token, supplied as the `API_TOKEN`
 * secret (a Wrangler secret in deployments, `.dev.vars` locally).
 *
 * This is deliberately the simplest scheme that keeps the API closed. Every
 * route except /health requires it.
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

/**
 * Rejects the request unless it carries the configured bearer token.
 *
 * Fails closed: if the secret is missing from the environment, every request
 * is refused (503) instead of being let through.
 *
 * @throws DomainError `unauthorized` for a missing or wrong token.
 * @throws DomainError `unavailable` when the Worker has no token configured.
 */
export async function requireBearerToken(
  request: Request,
  env: Cloudflare.Env,
  requestId: string,
): Promise<void> {
  const expected: string | undefined = env.API_TOKEN;
  if (!expected) {
    log("error", "API_TOKEN secret is not configured", { requestId });
    throw new DomainError("unavailable", "authentication is not configured");
  }
  const header = request.headers.get("authorization") ?? "";
  const presented = BEARER_PATTERN.exec(header)?.[1];
  if (presented === undefined || !(await secretsMatch(presented, expected))) {
    throw new DomainError(
      "unauthorized",
      "a valid bearer token is required in the Authorization header",
    );
  }
}
