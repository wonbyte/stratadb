import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearConfigCache,
  CONFIG_KV_KEY,
  DEFAULT_CONFIG,
  loadConfig,
  MAX_STALE_SECONDS_LIMIT,
  parseConfig,
  saveConfig,
  validateConfig,
  type RuntimeConfig,
} from "../../src/core/config";
import { DomainError } from "../../src/core/errors";

afterEach(async () => {
  await env.CONFIG.delete(CONFIG_KV_KEY);
  clearConfigCache();
});

const CUSTOM: RuntimeConfig = {
  cacheEnabled: false,
  maxStaleSeconds: 7,
  readOnly: true,
  rateLimitEnabled: false,
  orphanSweepEnabled: false,
  oauthEnabled: true,
};

describe("validateConfig", () => {
  it("accepts a complete configuration and drops unknown fields", () => {
    expect(validateConfig({ ...CUSTOM, extra: 1 })).toEqual(CUSTOM);
  });

  it("turns the orphan sweep on when a stored configuration predates it", () => {
    const { orphanSweepEnabled: _left, ...older } = CUSTOM;
    expect(validateConfig(older)).toEqual({
      ...CUSTOM,
      orphanSweepEnabled: true,
    });
    expect(parseConfig(older)).toEqual({ ...CUSTOM, orphanSweepEnabled: true });
  });

  it("leaves OAuth off when a stored configuration predates it", () => {
    const { oauthEnabled: _left, ...older } = CUSTOM;
    expect(validateConfig(older)).toEqual({ ...CUSTOM, oauthEnabled: false });
    expect(DEFAULT_CONFIG.oauthEnabled).toBe(false);
  });

  it.each([
    ["a non-boolean oauthEnabled", { ...CUSTOM, oauthEnabled: "on" }],
    ["a missing field", { cacheEnabled: true, readOnly: false }],
    ["a non-boolean cacheEnabled", { ...CUSTOM, cacheEnabled: "yes" }],
    ["a non-boolean readOnly", { ...CUSTOM, readOnly: 1 }],
    ["a non-boolean rateLimitEnabled", { ...CUSTOM, rateLimitEnabled: "on" }],
    [
      "a non-boolean orphanSweepEnabled",
      { ...CUSTOM, orphanSweepEnabled: "no" },
    ],
    ["a negative maxStaleSeconds", { ...CUSTOM, maxStaleSeconds: -1 }],
    ["a fractional maxStaleSeconds", { ...CUSTOM, maxStaleSeconds: 1.5 }],
    [
      "a maxStaleSeconds over the limit",
      { ...CUSTOM, maxStaleSeconds: MAX_STALE_SECONDS_LIMIT + 1 },
    ],
  ])("rejects %s", (_label, value) => {
    expect(() => validateConfig(value)).toThrow(DomainError);
  });
});

describe("parseConfig", () => {
  it("returns a valid stored configuration", () => {
    expect(parseConfig(CUSTOM)).toEqual(CUSTOM);
  });

  it.each([null, "text", 42, [], { cacheEnabled: "broken" }])(
    "falls back to the defaults for %j",
    (value) => {
      expect(parseConfig(value)).toEqual(DEFAULT_CONFIG);
    },
  );
});

describe("loadConfig", () => {
  it("returns the defaults when KV has nothing", async () => {
    expect(await loadConfig(env)).toEqual(DEFAULT_CONFIG);
  });

  it("returns what an operator saved", async () => {
    await saveConfig(env, CUSTOM);
    clearConfigCache();
    expect(await loadConfig(env)).toEqual(CUSTOM);
  });

  it("keeps its copy in memory instead of reading KV on every call", async () => {
    await loadConfig(env);
    // Changed behind this isolate's back, as another Worker would.
    await env.CONFIG.put(CONFIG_KV_KEY, JSON.stringify(CUSTOM));
    expect(await loadConfig(env)).toEqual(DEFAULT_CONFIG);
    // A cold isolate (or an expired copy) sees the change.
    clearConfigCache();
    expect(await loadConfig(env)).toEqual(CUSTOM);
  });

  it("ignores a corrupt stored value", async () => {
    await env.CONFIG.put(CONFIG_KV_KEY, "{not json");
    expect(await loadConfig(env)).toEqual(DEFAULT_CONFIG);
  });

  it("uses the defaults, not an error, when KV cannot be read", async () => {
    const broken = {
      CONFIG: {
        get: () => Promise.reject(new Error("KV is down")),
      },
    } as unknown as Cloudflare.Env;
    expect(await loadConfig(broken)).toEqual(DEFAULT_CONFIG);
  });

  it("keeps the last known configuration through a KV outage", async () => {
    let healthy = true;
    const flaky = {
      CONFIG: {
        get: () =>
          healthy
            ? Promise.resolve(CUSTOM)
            : Promise.reject(new Error("KV is down")),
      },
    } as unknown as Cloudflare.Env;
    expect(await loadConfig(flaky)).toEqual(CUSTOM);
    healthy = false;
    // Still within the in-memory lifetime: served from memory.
    expect(await loadConfig(flaky)).toEqual(CUSTOM);
  });

  it("does not retry KV on every request during an outage", async () => {
    let reads = 0;
    const broken = {
      CONFIG: {
        get: () => {
          reads += 1;
          return Promise.reject(new Error("KV is down"));
        },
      },
    } as unknown as Cloudflare.Env;
    await loadConfig(broken);
    await loadConfig(broken);
    expect(reads).toBe(1);
  });
});
