// The agent playground: a scripted multi-agent demo against a LOCAL
// Worker, narrated step by step. A planner agent mints narrow tokens for
// two workers; they claim jobs from a queue, take leases and write with
// fences; one stalls and loses its lease; one tries a key outside its
// scope; one stages a change set that the operator approves; then the
// operator suspends the misbehaving worker's client, reads its activity,
// undoes its last write and resumes it. The script itself is in
// scripts/agents-local.mjs, which test/e2e/agents-local.test.ts also runs.
//
// Usage, with `npm run dev` running in another terminal:
//   STRATADB_ADMIN_TOKEN=<the ADMIN_TOKEN of .dev.vars> \
//     node scripts/playground.mjs [--url=http://localhost:8787] [--keep]
//
// It refuses any host but localhost and 127.0.0.1. It creates two
// clients and deletes them at the end (`--keep` keeps them, to look
// around); the keys it wrote stay under their own hash tag. The admin
// token is read from STRATADB_ADMIN_TOKEN only, and no token is printed.

import { requireLocal, runPlayground } from "./agents-local.mjs";

function fail(message) {
  console.error(`playground: ${message}`);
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

let step = 0;
try {
  const { tag } = await runPlayground({
    url,
    fetch: (request) => fetch(request),
    adminToken,
    keep: process.argv.includes("--keep"),
    say: (actor, text) => {
      step += 1;
      console.log(`\n${String(step).padStart(2)}. [${actor}] ${text}`);
    },
  });
  console.log(`\nplayground: done. Its keys are under ${tag}.`);
} catch (error) {
  fail(
    error instanceof Error && error.constructor.name === "Mismatch"
      ? `unexpected answer: ${error.message}`
      : `could not run against ${url}: ${error instanceof Error ? error.name : "error"} (is \`npm run dev\` running?)`,
  );
}
