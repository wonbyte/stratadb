/**
 * The address a failed authentication is counted under
 * (src/worker/rate-limit.ts): an IPv6 address by its /48, read from
 * `cf-connecting-ipv6` when the zone's Pseudo IPv4 setting put a made-up
 * IPv4 address in `cf-connecting-ip`.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/core/config";
import { addressKey, enforceRateLimit } from "../../src/worker/rate-limit";

/** The test environment with its RATE_LIMITER replaced. */
function withLimiter(limiter: {
  limit: (options: { key: string }) => Promise<{ success: boolean }>;
}): Cloudflare.Env {
  const replaced: Cloudflare.Env = Object.assign(Object.create(env), {
    RATE_LIMITER: limiter,
  });
  return replaced;
}

/** Runs one unauthenticated request; returns the key it was counted under. */
async function keyOf(headers: Record<string, string>): Promise<string> {
  const keys: string[] = [];
  const limiter = {
    limit: ({ key }: { key: string }) => {
      keys.push(key);
      return Promise.resolve({ success: true });
    },
  };
  await enforceRateLimit(
    new Request("https://db.example/kv/a", { headers }),
    withLimiter(limiter),
    { ...DEFAULT_CONFIG, rateLimitEnabled: true },
    "test",
    null,
  );
  expect(keys).toHaveLength(1);
  return keys[0] ?? "";
}

describe("the failed-authentication key", () => {
  it("is an IPv6 address's /48 and an IPv4 address as it is", () => {
    expect(addressKey("2001:db8:aa:1::5")).toBe("2001:db8:aa::/48");
    expect(addressKey("203.0.113.9")).toBe("203.0.113.9");
  });

  it("is the /48 of cf-connecting-ipv6 when cf-connecting-ip holds a pseudo IPv4 address", async () => {
    const first = await keyOf({
      "cf-connecting-ip": "240.16.0.1",
      "cf-connecting-ipv6": "2001:db8:aa:1::5",
    });
    const second = await keyOf({
      "cf-connecting-ip": "240.99.7.3",
      "cf-connecting-ipv6": "2001:db8:aa:ffff::9",
    });
    expect(first).toBe("2001:db8:aa::/48");
    expect(second).toBe(first);
    expect(await keyOf({ "cf-connecting-ip": "203.0.113.9" })).toBe(
      "203.0.113.9",
    );
  });
});
