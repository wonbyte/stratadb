// Writes the Wrangler configuration of one deployment from its settings
// file, and prints the path it wrote.
//
//   node scripts/deploy-config.mjs <name>     reads deploy/<name>.json
//
// wrangler.jsonc stays the local development and test configuration, and
// everything a deployment shares with it (code, compatibility date,
// Durable Object classes, cron, required secrets, the bindings themselves)
// comes from there. A settings file holds only what differs per
// deployment and per Cloudflare account: the Worker's name, its custom
// domain, the names (and optionally the ids) of its KV namespaces, R2
// bucket and Analytics Engine dataset, and its rate limits. See
// docs/deploying.md for each field.
//
// The output is .wrangler.<name>.jsonc next to wrangler.jsonc (ignored by
// git), so that paths in it resolve as they do in wrangler.jsonc: a copy
// of wrangler.jsonc with one environment, <name>, holding the deployment.
// Deploy it with `wrangler deploy -c .wrangler.<name>.jsonc --env <name>`
// (scripts/deploy.sh does). An environment rather than a flat file keeps
// what Wrangler sends identical to the "env" block this replaced, down to
// the Worker's cf:service and cf:environment tags.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const FIELDS = new Set([
  "worker",
  "domain",
  "kvNamespaceIds",
  "backupBucket",
  "metricsDataset",
  "rateLimits",
]);

/** Reads deploy/<name>.json. */
export function readSettings(name) {
  if (!/^[a-z0-9-]+$/.test(name)) {
    throw new Error(`${name} is not a settings name (deploy/<name>.json)`);
  }
  return JSON.parse(readFileSync(join(ROOT, "deploy", `${name}.json`), "utf8"));
}

/** wrangler.jsonc as written (comments removed), not normalized. */
export async function readBaseConfig() {
  const { experimental_readRawConfig } = await import("wrangler");
  return experimental_readRawConfig({ config: join(ROOT, "wrangler.jsonc") })
    .rawConfig;
}

/**
 * Top-level fields an environment inherits, so they are not repeated in
 * it. Everything else (bindings, vars, secrets, cron) is copied into the
 * environment, because Wrangler does not inherit bindings.
 */
const INHERITED = new Set([
  "$schema",
  "name",
  "main",
  "compatibility_date",
  "observability",
  "exports",
  "env",
]);

/**
 * The deployment's configuration: wrangler.jsonc with one environment,
 * `name`, that has the settings in place of the local names. Throws on a
 * settings file with a missing, unknown or malformed field.
 */
export function renderConfig(base, settings, name) {
  const fail = (message) => {
    throw new Error(`deploy settings: ${message}`);
  };
  for (const field of Object.keys(settings)) {
    if (!FIELDS.has(field)) fail(`unknown field "${field}"`);
  }
  const { worker, domain, backupBucket, metricsDataset } = settings;
  const kvIds = settings.kvNamespaceIds ?? {};
  const rateLimits = settings.rateLimits ?? fail("rateLimits is required");

  if (typeof worker !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(worker)) {
    fail("worker must be a Worker name: lowercase letters, digits, hyphens");
  }
  if (
    domain !== undefined &&
    (typeof domain !== "string" || !/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(domain))
  ) {
    fail("domain, when set, must be a host name such as db.example.com");
  }
  if (
    typeof backupBucket !== "string" ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(backupBucket)
  ) {
    fail("backupBucket must be an R2 bucket name (3-63 of a-z, 0-9, -)");
  }
  if (
    typeof metricsDataset !== "string" ||
    !/^[A-Za-z0-9_]+$/.test(metricsDataset)
  ) {
    fail("metricsDataset must be a dataset name (letters, digits, _)");
  }

  const kvBindings = base.kv_namespaces.map((kv) => kv.binding);
  for (const [binding, id] of Object.entries(kvIds)) {
    if (!kvBindings.includes(binding)) {
      fail(`kvNamespaceIds.${binding} is not a KV binding in wrangler.jsonc`);
    }
    if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) {
      fail(`kvNamespaceIds.${binding} must be a 32-character namespace id`);
    }
  }

  const limitNames = base.ratelimits.map((limit) => limit.name);
  const namespaceIds = new Set();
  for (const name of limitNames) {
    const limit = rateLimits[name] ?? fail(`rateLimits.${name} is required`);
    if (
      typeof limit.namespaceId !== "string" ||
      !/^[1-9][0-9]*$/.test(limit.namespaceId)
    ) {
      fail(`rateLimits.${name}.namespaceId must be a positive integer string`);
    }
    if (namespaceIds.has(limit.namespaceId)) {
      fail(`rateLimits: namespace id ${limit.namespaceId} is used twice`);
    }
    namespaceIds.add(limit.namespaceId);
    if (!Number.isInteger(limit.limit) || limit.limit < 1) {
      fail(`rateLimits.${name}.limit must be a positive integer`);
    }
  }
  for (const name of Object.keys(rateLimits)) {
    if (!limitNames.includes(name)) {
      fail(`rateLimits.${name} is not a rate limit binding in wrangler.jsonc`);
    }
  }
  if (
    base.r2_buckets.length !== 1 ||
    base.analytics_engine_datasets.length !== 1
  ) {
    fail("wrangler.jsonc must have exactly one R2 bucket and one dataset");
  }

  if (!/^[a-z0-9-]+$/.test(name ?? "")) fail(`${name} is not a settings name`);
  const copied = Object.fromEntries(
    Object.entries(base).filter(([key]) => !INHERITED.has(key)),
  );
  const env = {
    name: worker,
    ...copied,
    // DEPLOYMENT namespaces the read cache: the Worker's name is unique
    // in the account.
    vars: { ...base.vars, DEPLOYMENT: worker },
    // Without a custom domain the Worker is on workers.dev, where the
    // Cache API stores nothing: every read goes to a shard.
    ...(domain === undefined
      ? { workers_dev: true }
      : {
          routes: [{ pattern: domain, custom_domain: true }],
          workers_dev: false,
        }),
    // Without an id, Wrangler creates the namespace on the first deploy and
    // finds it again through the deployed Worker's bindings.
    kv_namespaces: base.kv_namespaces.map((kv) =>
      kvIds[kv.binding] === undefined ? kv : { ...kv, id: kvIds[kv.binding] },
    ),
    // Always named: without a name, a deploy to an account where R2 is not
    // enabled skips creating the bucket and fails later with the unhelpful
    // "cannot inherit bindings" (code 10057).
    r2_buckets: [{ ...base.r2_buckets[0], bucket_name: backupBucket }],
    analytics_engine_datasets: [
      { ...base.analytics_engine_datasets[0], dataset: metricsDataset },
    ],
    // A namespace id must be unique in the account, or two Workers share
    // one counter.
    ratelimits: base.ratelimits.map((limit) => ({
      ...limit,
      namespace_id: rateLimits[limit.name].namespaceId,
      simple: { ...limit.simple, limit: rateLimits[limit.name].limit },
    })),
  };
  return { ...base, env: { [name]: env } };
}

/** Writes .wrangler.<name>.jsonc and returns its path. */
export async function writeConfig(name) {
  const config = renderConfig(await readBaseConfig(), readSettings(name), name);
  const path = join(ROOT, `.wrangler.${name}.jsonc`);
  writeFileSync(
    path,
    `// Generated by scripts/deploy-config.mjs from deploy/${name}.json and\n` +
      `// wrangler.jsonc. Do not edit: change those and run it again.\n` +
      `${JSON.stringify(config, null, 2)}\n`,
  );
  return path;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const name = process.argv[2];
  if (!name) {
    console.error("usage: node scripts/deploy-config.mjs <name>");
    process.exit(2);
  }
  try {
    console.log(await writeConfig(name));
  } catch (error) {
    console.error(`deploy-config: ${error.message}`);
    process.exit(2);
  }
}
