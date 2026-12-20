/**
 * Per-client rate limiting, using the Workers Rate Limiting binding.
 *
 * The limit itself (requests per period) is part of the binding in
 * cloudflare.config.ts and changes with a deploy. Whether limiting is applied at
 * all is a runtime setting (config.ts), so it can be switched off quickly.
 *
 * A request from the internet that authenticates is limited per client
 * (the client its token belongs to). One that fails authentication is
 * limited per address (`cf-connecting-ip`, set by Cloudflare on every
 * request from the internet and not forgeable by a client; an IPv6
 * address by its /48, `addressKey`, read from `cf-connecting-ipv6` when
 * the zone's Pseudo IPv4 setting put it there), so guessing
 * tokens is throttled; once an address is over its limit, a client token
 * it sends is counted before its record is looked up, so further guesses
 * cost no lookups (`recentlyThrottled`). Authenticated traffic is not keyed on the address
 * because many callers can share one: Workers in other Cloudflare
 * accounts reach the public hostname from a shared egress address, and an
 * anonymous caller could otherwise use up their budget.
 *
 * A request without it did not come through Cloudflare's edge. In
 * production that means a call over a SERVICE BINDING from another Worker
 * in the same account (an application using stratadb as its database);
 * locally, a test or `npm run dev`. All of such an application's users
 * share one connection, so a per-address limit would throttle the whole
 * application at once, and limiting its own users is the application's
 * job. These calls get a separate, much larger budget per caller instead
 * (the name sent in `x-stratadb-caller`, or "untagged"): high enough never
 * to slow normal use, low enough that a bug looping on requests is cut off
 * before it can swamp the shards.
 *
 * The limiter is approximate by design (counters are kept per location and
 * are eventually consistent), so this is protection against abuse and
 * runaway clients, not an exact quota.
 */

import type { RuntimeConfig } from "../core/config";
import { DomainError } from "../core/errors";
import { callerOf } from "./http";
import { errorNameFields, log } from "../core/log";

/** Header carrying the client address, set by Cloudflare's edge. */
const CLIENT_ADDRESS_HEADER = "cf-connecting-ip";
/**
 * The client's IPv6 address, which the edge sets when the zone's Pseudo
 * IPv4 setting overwrites `cf-connecting-ip` with an address made from it
 * (in 240.0.0.0/4). Read first: the pseudo address names one IPv6
 * address, so keying on it would let a caller rotate through its /48.
 */
const CLIENT_IPV6_HEADER = "cf-connecting-ipv6";

/** The address a request is limited under: `addressKey` of the client's. */
function clientKeyOf(request: Request): string | null {
  return addressKey(
    request.headers.get(CLIENT_IPV6_HEADER) ??
      request.headers.get(CLIENT_ADDRESS_HEADER),
  );
}

/**
 * Addresses this isolate recently refused for failed authentications, and
 * until when it keeps them. While an address is here, a client token it
 * sends is counted before its record is looked up (see `route`,
 * src/index.ts), so a flood of guesses costs no lookups. Held in memory
 * only, never logged.
 */
const throttled = new Map<string, number>();
/** How long an address stays in `throttled`: one limiter period. */
const THROTTLED_MS = 60_000;
/** Most addresses kept in `throttled`. */
const MAX_THROTTLED = 1_000;

/**
 * The key a failed authentication is counted under: an IPv4 address as
 * it is, an IPv6 address by its /48 network. One subscriber is often
 * given a whole /48 or /56 and can use any address in it, so counting
 * each address, or each /64, apart would let a caller rotate through
 * them to keep guessing tokens (found by the security audit). Everyone
 * behind one /48 shares a budget, which only matters to callers that
 * keep failing to authenticate. Null without an address.
 */
export function addressKey(address: string | null): string | null {
  if (address === null || !address.includes(":")) {
    return address;
  }
  // An IPv4 address written as IPv6 (`::ffff:192.0.2.1`) is that address.
  if (address.includes(".")) {
    return address.slice(address.lastIndexOf(":") + 1);
  }
  const [head = "", tail = ""] = address.toLowerCase().split("::", 2);
  const front = head === "" ? [] : head.split(":");
  const back = address.includes("::")
    ? tail === ""
      ? []
      : tail.split(":")
    : [];
  const groups = address.includes("::")
    ? [
        ...front,
        ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"),
        ...back,
      ]
    : front;
  return `${groups
    .slice(0, 3)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":")}::/48`;
}

/**
 * Whether this request's address was refused for failed authentications
 * within the last limiter period, in this isolate.
 */
export function recentlyThrottled(request: Request): boolean {
  const client = clientKeyOf(request);
  if (client === null) {
    return false;
  }
  const until = throttled.get(client);
  if (until === undefined) {
    return false;
  }
  if (until <= Date.now()) {
    throttled.delete(client);
    return false;
  }
  return true;
}

function rememberThrottled(client: string): void {
  throttled.delete(client);
  if (throttled.size >= MAX_THROTTLED) {
    const oldest = throttled.keys().next().value;
    if (oldest !== undefined) {
      throttled.delete(oldest);
    }
  }
  throttled.set(client, Date.now() + THROTTLED_MS);
}

/** For tests: forget throttled addresses. */
export function clearThrottled(): void {
  throttled.clear();
}

/** Whether the request came from the internet, through Cloudflare's edge. */
export function fromEdge(request: Request): boolean {
  return request.headers.has(CLIENT_ADDRESS_HEADER);
}

/**
 * Refuses the request when its client has exceeded the rate limit.
 * `authenticated` is the client name once the token is checked, or null
 * before that and when authentication failed.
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
  authenticated: string | null,
): Promise<void> {
  if (!config.rateLimitEnabled) {
    return;
  }
  const client = clientKeyOf(request);
  const caller = callerOf(request) || "untagged";
  let allowed: boolean;
  try {
    allowed = (
      client === null
        ? await env.CALLER_RATE_LIMITER.limit({ key: `caller:${caller}` })
        : await env.RATE_LIMITER.limit({
            key: authenticated === null ? client : `client:${authenticated}`,
          })
    ).success;
  } catch (error) {
    // By its name: a limiter's message may quote its key, a client
    // address [G1].
    log("warn", "rate limiter unavailable; request allowed", {
      requestId,
      ...errorNameFields(error),
    });
    return;
  }
  if (client !== null && authenticated === null) {
    if (allowed) {
      throttled.delete(client);
    } else {
      rememberThrottled(client);
    }
  }
  if (!allowed) {
    // The client address is personal data; the request id is enough to
    // find the request. A caller name is not, and says which part of an
    // application ran away.
    log("warn", "rate limited", {
      requestId,
      ...(client === null ? { caller } : {}),
      ...(client !== null && authenticated !== null
        ? { client: authenticated }
        : {}),
    });
    throw new DomainError(
      "rate_limited",
      "too many requests from this client; slow down and retry",
    );
  }
}
