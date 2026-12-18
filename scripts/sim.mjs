// The cluster simulation, for many seeds (test/sim/; docs/architecture.md,
// "How it is verified").
//
// Usage:
//   npm run sim -- [--seeds N] [--from S] [--steps K] [--concurrency C]
//
//   --seeds N        how many seeds to run (default 20)
//   --from S         the first seed (default 1): seeds S to S+N-1 run
//   --steps K        scheduler steps per seed (default: the check's, 160)
//   --concurrency C  steps run at once (default 1). Above 1, requests
//                    overlap inside the Durable Objects and a seed no
//                    longer runs the same way twice; every check still
//                    applies.
//
// Each seed runs in workerd with the real Durable Objects, KV, R2 and
// Cache API of the tests, against no deployment. A failing seed prints its
// violations and the command that runs it again on its own. Exits with
// vitest's status.

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const OPTIONS = {
  "--seeds": "STRATADB_SIM_SEEDS",
  "--from": "STRATADB_SIM_FROM",
  "--steps": "STRATADB_SIM_STEPS",
  "--concurrency": "STRATADB_SIM_CONCURRENCY",
};

const environment = { ...process.env, STRATADB_SIM_SEEDS: "20" };
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index++) {
  const name = args[index];
  const variable = OPTIONS[name];
  const value = args[index + 1];
  if (variable === undefined || value === undefined || !/^\d+$/.test(value)) {
    console.error(
      `usage: npm run sim -- [--seeds N] [--from S] [--steps K] [--concurrency C]`,
    );
    process.exit(2);
  }
  environment[variable] = value;
  index += 1;
}

const root = fileURLToPath(new URL("..", import.meta.url));
const result = spawnSync(
  "npx",
  [
    "vitest",
    "run",
    "test/sim/sim.test.ts",
    "--silent=false",
    // Only the requested seeds: the check's own seeds run in npm run check.
    "--testNamePattern",
    "many seeds",
  ],
  { cwd: root, env: environment, stdio: "inherit" },
);
process.exit(result.status ?? 1);
