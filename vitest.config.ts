import { loadAndParseConfig } from "@cloudflare/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Tests run inside workerd (the real Workers runtime) through the Cloudflare
// Vitest plugin, so Durable Objects, SQLite storage and RPC behave as they do
// in production. Bindings come from cloudflare.config.ts.
//
// API_TOKEN and ADMIN_TOKEN are secrets (`bindings.secret()` in
// cloudflare.config.ts). The plugin resolves required secrets from .dev.vars, .env or the process
// environment; setting them here gives the tests fixed values on every
// machine, including CI, without a secrets file. The bindings below set
// them again, over a developer's .dev.vars, whose example values the
// Worker refuses on any address but a loopback one (src/worker/auth.ts).
const TEST_TOKENS = {
  API_TOKEN: "test-api-token",
  ADMIN_TOKEN: "test-admin-token",
};
Object.assign(process.env, TEST_TOKENS);

// cloudflare.config.ts as cf reads it, for test/repo/repo-config.test.ts: the
// tests run inside workerd, which cannot load the config themselves.
const { config: cloudflareConfig } = await loadAndParseConfig(
  new URL("./cloudflare.config.ts", import.meta.url).pathname,
  { mode: "production" },
);

/** The seeds scripts/sim.mjs asks for, from its environment variables. */
function simRequest(): {
  seeds: number;
  from: number;
  steps: number;
  concurrency: number;
} | null {
  const seeds = process.env["STRATADB_SIM_SEEDS"];
  if (seeds === undefined) {
    return null;
  }
  const number = (name: string, fallback: number): number => {
    const value = Number(process.env[name] ?? fallback);
    return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
  };
  return {
    seeds: number("STRATADB_SIM_SEEDS", 1),
    from: number("STRATADB_SIM_FROM", 1),
    steps: number("STRATADB_SIM_STEPS", 0),
    concurrency: Math.max(1, number("STRATADB_SIM_CONCURRENCY", 1)),
  };
}

export default defineConfig({
  // The client's tests import it by its package name, as an app does, but
  // run its source: the package's `exports` point at a build (dist/) that
  // a test run would otherwise have to make first. test/tsconfig.json maps
  // the name the same way for tsc.
  resolve: {
    alias: {
      "@wonbyte/stratadb-client": new URL(
        "./client/src/index.ts",
        import.meta.url,
      ).pathname,
    },
  },
  plugins: [
    cloudflareTest({
      config: true,
      // The tests call the Worker directly, which counts as a service-
      // binding call with no caller name: thousands a minute, far beyond
      // the production limit in cloudflare.config.ts. Only this binding is
      // raised; RATE_LIMITER keeps its production value, which a test
      // checks.
      miniflare: {
        bindings: TEST_TOKENS,
        ratelimits: {
          CALLER_RATE_LIMITER: {
            namespace_id: "1001",
            simple: { limit: 1_000_000, period: 60 },
          },
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    provide: {
      cloudflareConfig: JSON.parse(JSON.stringify(cloudflareConfig)),
      // A long simulation run (`npm run sim`, scripts/sim.mjs); null runs
      // the few seeds of test/sim/sim.test.ts that every check runs.
      sim: simRequest(),
    },
    // Several tests drive hundreds of Durable Object round trips (a whole
    // rebalance, a crash matrix). The default of 5 seconds is too tight on
    // a small CI machine.
    testTimeout: 30_000,
  },
});
