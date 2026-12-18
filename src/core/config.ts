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
import { isObject } from "./validation";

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
  /**
   * Whether the OAuth 2.1 endpoints for the MCP server are served
   * (src/routes/oauth.ts): the metadata under /.well-known, client
   * registration, the consent page and the token endpoint, and whether
   * `/mcp` accepts the access tokens they issue. Off by default: with it
   * off none of those paths is routed before authentication, and an
   * OAuth access token opens nothing (THREAT-MODEL.md, S12).
   */
  readonly oauthEnabled: boolean;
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
  oauthEnabled: false,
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
 * `oauthEnabled` may be left out too, and is then off.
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
  const oauthEnabled =
    value["oauthEnabled"] === undefined ? false : value["oauthEnabled"];
  if (typeof oauthEnabled !== "boolean") {
    throw new DomainError("invalid_request", "oauthEnabled must be a boolean");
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
    oauthEnabled,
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
  if (!isObject(value)) {
    log("warn", "stored configuration is invalid; using defaults", {});
    return DEFAULT_CONFIG;
  }
  try {
    return validateConfig(value);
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

/**
 * The configuration as stored, read from KV (not this isolate's cached
 * copy), for a change of some of its fields (`PATCH /admin/config`).
 * KV serves the read from its cache at this location, so it can be up to
 * about a minute behind a write made elsewhere. Unlike {@link loadConfig}
 * it never falls back: a read that fails is `unavailable` (retryable), and
 * a stored value that is not JSON or does not validate is `misconfigured`
 * (a retry never succeeds; replace it whole with PUT), so that a change of
 * one field never writes defaults over the rest. No stored value at all is
 * the defaults, as it is for every reader.
 * @throws DomainError `unavailable` when it cannot be read, `misconfigured`
 * when it is invalid.
 */
export async function storedConfig(
  env: Cloudflare.Env,
): Promise<RuntimeConfig> {
  let text: string | null;
  try {
    text = await env.CONFIG.get(CONFIG_KV_KEY, "text");
  } catch (error) {
    log(
      "warn",
      "configuration unreadable for a change",
      errorNameFields(error),
    );
    throw new DomainError(
      "unavailable",
      "the stored configuration could not be read; nothing was changed",
    );
  }
  if (text === null) {
    return DEFAULT_CONFIG;
  }
  const invalid = new DomainError(
    "misconfigured",
    "the stored configuration is invalid; nothing was changed: replace it whole with PUT /admin/config",
  );
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid;
  }
  if (!isObject(value)) {
    throw invalid;
  }
  try {
    return validateConfig(value);
  } catch {
    throw invalid;
  }
}

/**
 * `stored` with the fields of `patch` changed, validated as a whole. A
 * patch names at least one field, and only fields of the configuration.
 * @throws DomainError `invalid_request`.
 */
export function patchedConfig(
  stored: RuntimeConfig,
  patch: Record<string, unknown>,
): RuntimeConfig {
  const fields = Object.keys(patch);
  if (fields.length === 0) {
    throw new DomainError("invalid_request", "name at least one setting");
  }
  for (const field of fields) {
    if (!Object.hasOwn(DEFAULT_CONFIG, field)) {
      throw new DomainError(
        "invalid_request",
        "a patch names only settings of the configuration",
      );
    }
  }
  return validateConfig({ ...stored, ...patch });
}
