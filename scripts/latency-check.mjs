// Latency and error alert from Analytics Engine.
//
//   node scripts/latency-check.mjs [--window=60] [--min-requests=50]
//     [--budget=/kv:p99:1500,/ledger/transfers:p99:2000] [--max-5xx=1]
//     [--deployment=production | --dataset=<name>]
//
// Reads the request metrics the Worker writes (src/observability.ts) for
// the last --window minutes and fails when a route that served at least
// --min-requests requests broke its latency budget, or when more than
// --max-5xx percent of all requests answered 5xx. Routes with fewer
// requests are listed but not judged: one cold start decides the p99 of a
// quiet hour. The dataset is the metricsDataset of deploy/<deployment>.json
// (production by default), or --dataset.
//
// Needs CLOUDFLARE_ACCOUNT_ID and ANALYTICS_API_TOKEN, a token with only
// "Account Analytics: Read". Without the token it warns and exits 0, so an
// unconfigured schedule does not fail every hour.
//
// Exit status: 0 when within budget, 1 when not, 2 on bad usage or when
// the query fails.

import { readFileSync } from "node:fs";

const DEFAULT_BUDGETS =
  "/kv:p99:1500,/kv/list:p99:1500,/batch/get:p99:2000,/transactions/commit:p99:1500,/ledger/transfers:p99:2000";

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .filter((arg) => arg.startsWith("--"))
    .map((arg) => {
      const [name, ...rest] = arg.slice(2).split("=");
      return [name, rest.length > 0 ? rest.join("=") : "true"];
    }),
);

function fail(message) {
  console.error(`latency-check: ${message}`);
  process.exit(2);
}

function number(name, fallback) {
  const value = Number(args[name] ?? fallback);
  if (!Number.isFinite(value) || value < 0) {
    fail(`--${name} must be a non-negative number`);
  }
  return value;
}

const WINDOW_MINUTES = number("window", 60);
const MIN_REQUESTS = number("min-requests", 50);
const MAX_5XX_PERCENT = number("max-5xx", 1);
const DEPLOYMENT = args["deployment"] ?? "production";
if (!/^[a-z0-9-]+$/.test(DEPLOYMENT)) {
  fail("--deployment must name a file in deploy/");
}
const DATASET =
  args["dataset"] ??
  JSON.parse(
    readFileSync(new URL(`../deploy/${DEPLOYMENT}.json`, import.meta.url)),
  ).metricsDataset;
if (!/^[A-Za-z0-9_]+$/.test(DATASET)) {
  fail("--dataset must be a plain dataset name");
}
const QUANTILES = { p50: 0.5, p95: 0.95, p99: 0.99 };
const BUDGETS = (args["budget"] || DEFAULT_BUDGETS)
  .split(",")
  .filter((part) => part !== "")
  .map((part) => {
    const [route, quantile, ms] = part.split(":");
    if (!route || !(quantile in QUANTILES) || !Number.isFinite(Number(ms))) {
      fail(`bad budget "${part}", expected <route>:<p50|p95|p99>:<ms>`);
    }
    return { route, quantile, ms: Number(ms) };
  });

const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.ANALYTICS_API_TOKEN;
if (!token) {
  console.log(
    "::warning::ANALYTICS_API_TOKEN is not set: latency alert skipped (see docs/runbook.md)",
  );
  process.exit(0);
}
if (!account) {
  fail("CLOUDFLARE_ACCOUNT_ID is not set");
}

// index1 = 'transfer' rows are transfer outcomes, not requests.
const query = `
  SELECT blob1 AS route,
    SUM(_sample_interval) AS requests,
    SUM(_sample_interval * IF(blob4 = '5xx', 1, 0)) AS errors,
    quantileWeighted(0.5)(double1, _sample_interval) AS p50,
    quantileWeighted(0.95)(double1, _sample_interval) AS p95,
    quantileWeighted(0.99)(double1, _sample_interval) AS p99
  FROM ${DATASET}
  WHERE timestamp > NOW() - INTERVAL '${WINDOW_MINUTES}' MINUTE
    AND index1 != 'transfer'
  GROUP BY route
  ORDER BY requests DESC`;

const response = await fetch(
  `https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`,
  {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" },
    body: query,
    signal: AbortSignal.timeout(30_000),
  },
);
if (!response.ok) {
  fail(
    `query answered ${response.status}: ${(await response.text()).slice(0, 300)}`,
  );
}
const rows = (await response.json()).data.map((row) => ({
  route: row.route,
  requests: Number(row.requests),
  errors: Number(row.errors),
  p50: Math.round(row.p50),
  p95: Math.round(row.p95),
  p99: Math.round(row.p99),
}));

const lines = [
  `latency-check: ${DATASET}, last ${WINDOW_MINUTES} minutes`,
  "route                    requests  5xx  p50ms  p95ms  p99ms",
  ...rows.map(
    (row) =>
      `${row.route.padEnd(24)} ${String(row.requests).padStart(8)} ${String(row.errors).padStart(4)} ${String(row.p50).padStart(6)} ${String(row.p95).padStart(6)} ${String(row.p99).padStart(6)}`,
  ),
];

const breaches = [];
for (const budget of BUDGETS) {
  const row = rows.find((candidate) => candidate.route === budget.route);
  if (row === undefined || row.requests < MIN_REQUESTS) {
    continue;
  }
  if (row[budget.quantile] > budget.ms) {
    breaches.push(
      `${budget.route} ${budget.quantile} ${row[budget.quantile]}ms > ${budget.ms}ms over ${row.requests} requests`,
    );
  }
}
const total = rows.reduce((sum, row) => sum + row.requests, 0);
const errors = rows.reduce((sum, row) => sum + row.errors, 0);
if (total >= MIN_REQUESTS && (errors / total) * 100 > MAX_5XX_PERCENT) {
  breaches.push(
    `${((errors / total) * 100).toFixed(2)}% of ${total} requests answered 5xx (allowed ${MAX_5XX_PERCENT}%)`,
  );
}

lines.push(
  breaches.length === 0
    ? "latency-check: within budget"
    : breaches
        .map((breach) => `latency-check: OVER BUDGET: ${breach}`)
        .join("\n"),
);
console.log(lines.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) {
  const { appendFileSync } = await import("node:fs");
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `## Production latency\n\`\`\`\n${lines.join("\n")}\n\`\`\`\n`,
  );
}
for (const breach of breaches) {
  console.log(`::error::${breach}`);
}
process.exit(breaches.length === 0 ? 0 : 1);
