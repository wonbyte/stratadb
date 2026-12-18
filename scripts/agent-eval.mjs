#!/usr/bin/env node
// Prints the agent evaluation's scorecard: for every error code, whether
// a scripted agent, reading only `retryable`, `hint`, `Retry-After` and
// the routes a hint names, reaches the right recovery through MCP, and in
// how many tool calls (test/support/agent-eval.ts). It runs
// test/e2e/agent-eval.test.ts inside workerd, against the Worker in
// process: no deployment, no network, no model.
//
//   node scripts/agent-eval.mjs
//
// It exits 1 when a code fails, as `npm run check` does.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "stratadb-agent-eval-"));
const report = join(work, "report.json");
let status = 1;
try {
  const run = spawnSync(
    process.execPath,
    [
      join(root, "node_modules", "vitest", "vitest.mjs"),
      "run",
      "test/e2e/agent-eval.test.ts",
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${report}`,
    ],
    {
      cwd: root,
      stdio: "inherit",
      env: {
        ...process.env,
        CF_SEND_TELEMETRY: "false",
        WRANGLER_SEND_METRICS: "false",
        DO_NOT_TRACK: "1",
      },
    },
  );
  status = run.status ?? 1;
  const results = JSON.parse(readFileSync(report, "utf8")).testResults ?? [];
  const scorecard = results
    .flatMap((file) => file.assertionResults ?? [])
    .map((test) => test.meta?.scorecard)
    .find((text) => typeof text === "string");
  console.log(
    scorecard === undefined
      ? "agent eval: no scorecard (the run stopped before it)"
      : `\n${scorecard}`,
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exit(status);
