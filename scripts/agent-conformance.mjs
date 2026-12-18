// Checks the agent contract against a LOCAL Worker, step by step, and
// prints pass or fail for each: whoami, a dry run that writes nothing, an
// idempotent retry, a schema violation's shape, errors' `retryable` and
// `hint`, MCP tools/list, a change set staged, a lease and its fence, and
// the activity log. The steps are in scripts/agents-local.mjs, which
// test/e2e/agents-local.test.ts also runs, so they follow the code.
//
// Usage, with `npm run dev` running in another terminal:
//   STRATADB_ADMIN_TOKEN=<the ADMIN_TOKEN of .dev.vars> \
//     node scripts/agent-conformance.mjs [--url=http://localhost:8787]
//
// It refuses any host but localhost and 127.0.0.1: it creates a client,
// a key schema and a change set, and deletes them when done. The admin
// token is read from STRATADB_ADMIN_TOKEN only, and never printed.

import { requireLocal, runConformance } from "./agents-local.mjs";

function fail(message) {
  console.error(`agent-conformance: ${message}`);
  process.exit(2);
}

const flag = process.argv.find((arg) => arg.startsWith("--url="));
const url =
  flag?.slice("--url=".length) ??
  process.env.STRATADB_URL ??
  "http://localhost:8787";
try {
  requireLocal(url);
} catch (error) {
  fail(error.message);
}
const adminToken = process.env.STRATADB_ADMIN_TOKEN;
if (!adminToken) {
  fail(
    "set STRATADB_ADMIN_TOKEN to the local Worker's ADMIN_TOKEN (in .dev.vars)",
  );
}

let results;
try {
  results = await runConformance({
    url,
    fetch: (request) => fetch(request),
    adminToken,
    onResult: ({ step, ok, detail }) =>
      console.log(`${ok ? "PASS" : "FAIL"}  ${step}: ${detail}`),
  });
} catch (error) {
  // A setup step failed (the Worker is not running, the token is wrong):
  // its name only, as a message could quote a request.
  fail(
    error instanceof Error && error.constructor.name === "Mismatch"
      ? error.message
      : `could not run against ${url}: ${error instanceof Error ? error.name : "error"} (is \`npm run dev\` running?)`,
  );
}
const failed = results.filter((result) => !result.ok).length;
console.log(
  failed === 0
    ? `agent-conformance: all ${results.length} steps pass`
    : `agent-conformance: ${failed} of ${results.length} steps FAIL`,
);
process.exit(failed === 0 ? 0 : 1);
