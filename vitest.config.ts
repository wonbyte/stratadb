import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Tests run inside workerd (the real Workers runtime) through the Cloudflare
// Vitest plugin, so Durable Objects, SQLite storage and RPC behave as they do
// in production. Bindings come from wrangler.jsonc.
//
// API_TOKEN and ADMIN_TOKEN are required secrets (wrangler.jsonc, `secrets.required`). The
// plugin resolves required secrets from .dev.vars, .env or the process
// environment; setting it here gives the tests a fixed value on every
// machine, including CI, without a secrets file.
process.env["API_TOKEN"] = "test-api-token";
process.env["ADMIN_TOKEN"] = "test-admin-token";

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  test: {
    include: ["test/**/*.test.ts"],
    // Several tests drive hundreds of Durable Object round trips (a whole
    // rebalance, a crash matrix). The default of 5 seconds is too tight on
    // a small CI machine.
    testTimeout: 30_000,
  },
});
