/**
 * Runtime configuration, stored in Workers KV.
 *
 * KV is the right place for settings like these: they are read on every
 * request, changed rarely, and it does not matter if a change takes a
 * minute to reach every location. For the same reason nothing here may be
 * load-bearing for correctness: KV is eventually consistent, so different
 * Workers can see different values for a while. These are operator knobs,
 * not a coordination mechanism.
 */

import { DomainError } from "./errors";
import { errorNameFields, log } from "./log";

/** The settings an operator can change without a deploy. */
export interface RuntimeConfig {
  /** Whether key-value reads may use the Cache API at all. */
  readonly cacheEnabled: boolean;
  /**
   * The most staleness, in seconds, a client may ask for with
   * `Cache-Control: max-stale`. Zero turns stale reads off.
   */
  readonly maxStaleSeconds: number;
  /**
   * Maintenance switch: reject writes with 503. Takes effect gradually (KV
   * propagation plus the in-memory cache below), so it is for planned
   * maintenance, not for guaranteeing that no write is in flight.
   */
  readonly readOnly: boolean;
  /** Whether per-client rate limiting is applied (see rate-limit.ts). */
  readonly rateLimitEnabled: boolean;
  /**
   * Whether the Directory's orphan sweep runs (orphan-sweep.ts): it puts
   * the R2 objects of large values that nothing references in the trash.
   * It also stops while `readOnly` is on.
   */
  readonly orphanSweepEnabled: boolean;
}

/** The KV key holding the configuration. */
export const CONFIG_KV_KEY = "config";

/** Upper bound an operator may set for {@link RuntimeConfig.maxStaleSeconds}. */
export const MAX_STALE_SECONDS_LIMIT = 300;

/** Used when KV has no configuration, or an unreadable one. */
export const DEFAULT_CONFIG: RuntimeConfig = {
  cacheEnabled: true,
  maxStaleSeconds: 30,
  readOnly: false,
  rateLimitEnabled: true,
  orphanSweepEnabled: true,
};

/**
 * How long an isolate keeps the configuration in memory before reading KV
 * again, in milliseconds. Keeps KV out of the per-request path.
 */
export const CONFIG_CACHE_TTL_MS = 30_000;

/**
 * Validates a complete configuration, as submitted by an operator.
 * `orphanSweepEnabled` may be left out (it came later): it is then on, so
 * that a configuration stored before it still validates as a whole.
 * @throws DomainError `invalid_request` naming the offending field.
 */
export function validateConfig(value: Record<string, unknown>): RuntimeConfig {
  const { cacheEnabled, maxStaleSeconds, readOnly, rateLimitEnabled } = value;
  const orphanSweepEnabled =
    value["orphanSweepEnabled"] === undefined
      ? true
      : value["orphanSweepEnabled"];
  if (typeof cacheEnabled !== "boolean") {
    throw new DomainError("invalid_request", "cacheEnabled must be a boolean");
  }
  if (typeof readOnly !== "boolean") {
    throw new DomainError("invalid_request", "readOnly must be a boolean");
  }
  if (typeof rateLimitEnabled !== "boolean") {
    throw new DomainError(
      "invalid_request",
      "rateLimitEnabled must be a boolean",
    );
  }
  if (typeof orphanSweepEnabled !== "boolean") {
    throw new DomainError(
      "invalid_request",
      "orphanSweepEnabled must be a boolean",
    );
  }
  if (
    typeof maxStaleSeconds !== "number" ||
    !Number.isSafeInteger(maxStaleSeconds) ||
    maxStaleSeconds < 0 ||
    maxStaleSeconds > MAX_STALE_SECONDS_LIMIT
  ) {
    throw new DomainError(
      "invalid_request",
      `maxStaleSeconds must be an integer between 0 and ${MAX_STALE_SECONDS_LIMIT}`,
    );
  }
  return {
    cacheEnabled,
    maxStaleSeconds,
    readOnly,
    rateLimitEnabled,
    orphanSweepEnabled,
  };
}

/**
 * Interprets whatever KV returned. Anything that does not validate falls
 * back to the defaults as a whole: a half-applied configuration is harder
 * to reason about than a known one, and a typo in KV must not take the
 * service down.
 */
export function parseConfig(value: unknown): RuntimeConfig {
  if (value === null) {
    return DEFAULT_CONFIG;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    log("warn", "stored configuration is invalid; using defaults", {});
    return DEFAULT_CONFIG;
  }
  try {
    return validateConfig(value as Record<string, unknown>);
  } catch (error) {
    log(
      "warn",
      "stored configuration is invalid; using defaults",
      errorNameFields(error),
    );
    return DEFAULT_CONFIG;
  }
}

/**
 * How long a failed read of the configuration is remembered, in
 * milliseconds. During a KV outage the fallback is used without trying KV
 * again on every request (each failed try costs the request its latency).
 */
export const CONFIG_FAILURE_TTL_MS = 5_000;

/**
 * The isolate-wide copy. Lost when the isolate is recycled; only a cache.
 * `loadedAt` is set back after a failed read so that it expires sooner.
 */
let cached: { config: RuntimeConfig; loadedAt: number } | null = null;

/** Forgets the in-memory copy. For tests, and after an admin update. */
export function clearConfigCache(): void {
  cached = null;
}

/**
 * Returns the current configuration, reading KV at most once per
 * {@link CONFIG_CACHE_TTL_MS} per isolate. If KV cannot be read, the last
 * known configuration (or the defaults) is used: a KV outage must not turn
 * into an outage of the whole service.
 */
export async function loadConfig(env: Cloudflare.Env): Promise<RuntimeConfig> {
  // Date.now() is used for cache expiry only.
  const now = Date.now();
  if (cached !== null && now - cached.loadedAt < CONFIG_CACHE_TTL_MS) {
    return cached.config;
  }
  // Not shared between concurrent requests: a promise left behind by a
  // request that has ended can never settle.
  try {
    const config = parseConfig(await env.CONFIG.get(CONFIG_KV_KEY, "json"));
    cached = { config, loadedAt: now };
    return config;
  } catch (error) {
    log(
      "warn",
      "configuration unavailable; using fallback",
      errorNameFields(error),
    );
    const config = cached?.config ?? DEFAULT_CONFIG;
    cached = {
      config,
      loadedAt: now - CONFIG_CACHE_TTL_MS + CONFIG_FAILURE_TTL_MS,
    };
    return config;
  }
}

/** Stores a validated configuration and refreshes this isolate's copy. */
export async function saveConfig(
  env: Cloudflare.Env,
  config: RuntimeConfig,
): Promise<void> {
  await env.CONFIG.put(CONFIG_KV_KEY, JSON.stringify(config));
  cached = { config, loadedAt: Date.now() };
}
