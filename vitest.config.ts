import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Tests run inside workerd (the real Workers runtime) through the Cloudflare
// Vitest plugin, so Durable Objects, SQLite storage and RPC behave as they do
// in production. Bindings come from wrangler.jsonc.
//
// API_TOKEN and ADMIN_TOKEN are required secrets (wrangler.jsonc, `secrets.required`). The
// plugin resolves required secrets from .dev.vars, .env or the process
// environment; setting them here gives the tests fixed values on every
// machine, including CI, without a secrets file. The bindings below set
// them again, over a developer's .dev.vars, whose example values the
// Worker refuses on any address but a loopback one (src/auth.ts).
const TEST_TOKENS = {
  API_TOKEN: "test-api-token",
  ADMIN_TOKEN: "test-admin-token",
};
Object.assign(process.env, TEST_TOKENS);

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // The tests call the Worker directly, which counts as a service-
      // binding call with no caller name: thousands a minute, far beyond
      // the production limit in wrangler.jsonc. Only this binding is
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
    // Several tests drive hundreds of Durable Object round trips (a whole
    // rebalance, a crash matrix). The default of 5 seconds is too tight on
    // a small CI machine.
    testTimeout: 30_000,
  },
});
