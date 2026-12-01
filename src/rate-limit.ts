/**
 * Per-client rate limiting, using the Workers Rate Limiting binding.
 *
 * The limit itself (requests per period) is part of the binding in
 * wrangler.jsonc and changes with a deploy. Whether limiting is applied at
 * all is a runtime setting (config.ts), so it can be switched off quickly.
 *
 * Clients are told apart by the address Cloudflare saw the request come
 * from (`cf-connecting-ip`). That header is set by Cloudflare on every
 * request from the internet and cannot be forged or removed by a client;
 * a request without it did not come through Cloudflare's edge (a test, or
 * local development) and is not limited.
 *
 * The limiter is approximate by design (counters are kept per location and
 * are eventually consistent), so this is protection against abuse and
 * runaway clients, not an exact quota.
 */

import type { RuntimeConfig } from "./config";
import { DomainError } from "./errors";
import { errorFields, log } from "./log";

/** Header carrying the client address, set by Cloudflare's edge. */
const CLIENT_ADDRESS_HEADER = "cf-connecting-ip";

/**
 * Refuses the request when its client has exceeded the rate limit.
 *
 * Fails OPEN: if the limiter itself cannot be reached, the request is let
 * through and the failure is logged. An outage of the limiter must not
 * become an outage of the database.
 *
 * @throws DomainError `rate_limited` (HTTP 429 with Retry-After).
 */
export async function enforceRateLimit(
  request: Request,
  env: Cloudflare.Env,
  config: RuntimeConfig,
  requestId: string,
): Promise<void> {
  const client = request.headers.get(CLIENT_ADDRESS_HEADER);
  if (!config.rateLimitEnabled || client === null) {
    return;
  }
  let allowed: boolean;
  try {
    allowed = (await env.RATE_LIMITER.limit({ key: client })).success;
  } catch (error) {
    log("warn", "rate limiter unavailable; request allowed", {
      requestId,
      ...errorFields(error),
    });
    return;
  }
  if (!allowed) {
    // The client address is personal data; the request id is enough to
    // find the request.
    log("warn", "rate limited", { requestId });
    throw new DomainError(
      "rate_limited",
      "too many requests from this client; slow down and retry",
    );
  }
}
