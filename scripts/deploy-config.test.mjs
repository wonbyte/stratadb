// Tests for scripts/deploy-config.mjs, run by `npm run check` with
// `node --test` (they need Node.js and Wrangler, not the Workers runtime).
//
// The main one proves that moving the deployments out of wrangler.jsonc's
// "env" block changed nothing they deploy: for production and the load
// test, Wrangler's own reading of the generated configuration equals its
// reading of `--env <name>` on wrangler.jsonc with the old "env" block
// (scripts/fixtures/deploy-envs-5a2b574.jsonc) put back.

import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { experimental_readRawConfig, unstable_readConfig } from "wrangler";
import {
  ROOT,
  readBaseConfig,
  readSettings,
  renderConfig,
} from "./deploy-config.mjs";

const base = await readBaseConfig();
const written = [];
after(() => written.forEach((path) => rmSync(path, { force: true })));

/** Writes a configuration next to wrangler.jsonc, removed after the run. */
function writeTemporary(name, config) {
  const path = join(ROOT, `.wrangler.test-${name}.jsonc`);
  writeFileSync(path, JSON.stringify(config));
  written.push(path);
  return path;
}

/** What Wrangler deploys for a configuration, minus where it was read from. */
function resolved(path, env) {
  const config = unstable_readConfig(
    { config: path, env },
    { hideWarnings: true },
  );
  const { configPath, userConfigPath, ...rest } = config;
  assert.equal(configPath, path);
  assert.equal(userConfigPath, path);
  return rest;
}

/** The environment renderConfig makes for these settings. */
function deployment(name, settings) {
  return renderConfig(base, settings, name).env[name];
}

const oldEnvs = experimental_readRawConfig({
  config: join(ROOT, "scripts/fixtures/deploy-envs-5a2b574.jsonc"),
}).rawConfig;

for (const name of ["production", "loadtest"]) {
  test(`deploy/${name}.json deploys what env.${name} deployed`, () => {
    const before = writeTemporary(`before-${name}`, {
      ...base,
      env: { [name]: oldEnvs[name] },
    });
    const now = writeTemporary(
      `now-${name}`,
      renderConfig(base, readSettings(name), name),
    );
    assert.deepEqual(resolved(now, name), resolved(before, name));
  });
}

test("production keeps its name, domain, data and limits", () => {
  const config = deployment("production", readSettings("production"));
  assert.equal(config.name, "stratadb-production");
  assert.equal(config.vars.DEPLOYMENT, "stratadb-production");
  assert.deepEqual(config.routes, [
    { pattern: "db.wonbyte.dev", custom_domain: true },
  ]);
  assert.equal(config.workers_dev, false);
  assert.deepEqual(config.kv_namespaces, [
    { binding: "SHARD_MAP", id: "2d28c9f808b744feb907b309fca3a758" },
    { binding: "CONFIG", id: "0197f574a1c44b18a70e6ad298a044f8" },
  ]);
  assert.equal(config.r2_buckets[0].bucket_name, "stratadb-production-backups");
  assert.equal(
    config.analytics_engine_datasets[0].dataset,
    "stratadb_requests_production",
  );
  assert.deepEqual(
    config.ratelimits.map((l) => [l.name, l.namespace_id, l.simple.limit]),
    [
      ["RATE_LIMITER", "1002", 600],
      ["CALLER_RATE_LIMITER", "1003", 6000],
    ],
  );
});

test("the example renders, with no pinned ids", () => {
  const config = renderConfig(base, readSettings("example"), "example");
  assert.deepEqual(Object.keys(config.env), ["example"]);
  assert.equal(config.name, base.name);
  assert.equal(config.env.example.name, "stratadb-mydb");
  assert.deepEqual(config.env.example.kv_namespaces, [
    { binding: "SHARD_MAP" },
    { binding: "CONFIG" },
  ]);
});

test("without a domain, the deployment is on workers.dev", () => {
  const { domain: _domain, ...settings } = readSettings("example");
  const config = deployment("example", settings);
  assert.equal(config.workers_dev, true);
  assert.equal(config.routes, undefined);
});

test("settings mistakes are refused with the field's name", () => {
  const good = readSettings("example");
  const cases = [
    [{ ...good, bucket: "x" }, /unknown field "bucket"/],
    [{ ...good, worker: "Stratadb" }, /worker must be/],
    [{ ...good, domain: "https://db.example.com" }, /domain/],
    [{ ...good, backupBucket: undefined }, /backupBucket/],
    [{ ...good, metricsDataset: "a-b" }, /metricsDataset/],
    [{ ...good, kvNamespaceIds: { CACHE: "0".repeat(32) } }, /CACHE/],
    [{ ...good, kvNamespaceIds: { CONFIG: "abc" } }, /kvNamespaceIds.CONFIG/],
    [{ ...good, rateLimits: undefined }, /rateLimits is required/],
    [
      { ...good, rateLimits: { RATE_LIMITER: good.rateLimits.RATE_LIMITER } },
      /rateLimits.CALLER_RATE_LIMITER is required/,
    ],
    [
      {
        ...good,
        rateLimits: {
          RATE_LIMITER: { namespaceId: "7", limit: 1 },
          CALLER_RATE_LIMITER: { namespaceId: "7", limit: 1 },
        },
      },
      /used twice/,
    ],
    [
      {
        ...good,
        rateLimits: {
          ...good.rateLimits,
          RATE_LIMITER: { namespaceId: 1002, limit: 600 },
        },
      },
      /namespaceId must be/,
    ],
  ];
  for (const [settings, message] of cases) {
    assert.throws(() => renderConfig(base, settings, "example"), message);
  }
});

test("wrangler.jsonc names no deployment", () => {
  const text = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8");
  assert.equal(base.env, undefined);
  for (const name of ["production", "loadtest"]) {
    const settings = readSettings(name);
    for (const value of [
      settings.worker,
      settings.domain,
      settings.backupBucket,
      settings.metricsDataset,
      ...Object.values(settings.kvNamespaceIds ?? {}),
    ]) {
      if (value !== undefined) assert.ok(!text.includes(value), value);
    }
  }
});
