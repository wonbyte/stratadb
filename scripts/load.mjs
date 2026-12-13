// Load test: drives a DEPLOYED stratadb Worker with concurrent clients, then
// checks that nothing was lost or invented.
//
// Usage:
//   LOAD_URL=https://... LOAD_API_TOKEN=... LOAD_ADMIN_TOKEN=... node scripts/load.mjs \
//     [--duration=30] [--concurrency=16] [--accounts=20] [--max-error-rate=0.01] \
//     [--budget=kv-read:p99:100,transfer-2pc:p99:600] [--json=report.json]
//
// --budget  latency budgets in milliseconds, as <operation>:<p50|p95|p99>:<ms>
//           (comma-separated); the run fails when one is exceeded
// --json    also writes the results as JSON, for comparing runs
//
// NOT for a deployment that holds real data: it writes keys and accounts
// named after the run, and the accounts can never be removed. Against
// anything but localhost it refuses to start unless LOAD_CONFIRM is set to
// the target's host name, as a deliberate "this deployment holds no data".
//
// What it does
//   Each client loops over a mix of operations: key-value writes and reads,
//   listings of a tag's keys, batch reads across slots, commits across two
//   tags, conditional counter increments, and transfers between random
//   accounts (which land on the same shard or on different shards as
//   chance has it).
//   Requests that get a 5xx are retried with the same idempotency key.
//
// What it checks afterwards
//   - every listing came back in key order under its prefix, and every
//     batch read in request order;
//   - every account's balance equals the starting balance plus and minus
//     the transfers the server acknowledged: none lost, none applied twice;
//   - the shared counter equals the number of acknowledged increments;
//   - the cluster's own deep audit reports it consistent;
//   - the share of failed requests is below the allowed error rate;
//   - every latency budget given is met.
//
// Transfers are reported by the path the server says they took, from its
// Server-Timing header: transfer-local (both accounts on one shard) and
// transfer-2pc (two-phase commit), with the coordinator's phases below.
// The server sends it only to API_TOKEN, which is what this script uses.
//
// Exit status: 0 when every check passes, 1 otherwise.

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .filter((arg) => arg.startsWith("--"))
    .map((arg) => {
      const [name, value = "true"] = arg.slice(2).split("=");
      return [name, value];
    }),
);

/** Reads a numeric option. */
function option(name, fallback) {
  const value = Number(args[name] ?? fallback);
  if (!Number.isFinite(value) || value < 0) {
    console.error(`load: --${name} must be a non-negative number`);
    process.exit(2);
  }
  return value;
}

/** Reads a required environment variable or exits with a clear message. */
function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`load: the ${name} environment variable is required`);
    process.exit(2);
  }
  return value;
}

const baseUrl = requireEnv("LOAD_URL").replace(/\/+$/, "");
{
  const { hostname } = new URL(baseUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  if (!local && process.env.LOAD_CONFIRM !== hostname) {
    console.error(
      `load: ${hostname} is not local. The load test writes data that can never be removed.\n` +
        `If ${hostname} holds no real data, run again with LOAD_CONFIRM=${hostname}.`,
    );
    process.exit(2);
  }
}
const apiToken = requireEnv("LOAD_API_TOKEN");
const adminToken = requireEnv("LOAD_ADMIN_TOKEN");
const DURATION_SECONDS = option("duration", 30);
const CONCURRENCY = option("concurrency", 16);
const ACCOUNT_COUNT = option("accounts", 20);
const MAX_ERROR_RATE = option("max-error-rate", 0.01);
const BUDGETS = parseBudgets(args["budget"] ?? "");
const JSON_REPORT = args["json"];

/** Parses --budget into [{ kind, quantile, ms }]. */
function parseBudgets(text) {
  return text
    .split(",")
    .filter((part) => part !== "")
    .map((part) => {
      const [kind, quantile, ms] = part.split(":");
      if (
        !kind ||
        !["p50", "p95", "p99"].includes(quantile) ||
        !(Number(ms) > 0)
      ) {
        console.error(
          `load: --budget entry "${part}" is not <operation>:<p50|p95|p99>:<ms>`,
        );
        process.exit(2);
      }
      return { kind, quantile, ms: Number(ms) };
    });
}

/** Minor units each account starts with. */
const FUNDING = 10_000;
/** Largest single transfer, in minor units. */
const MAX_TRANSFER = 500;
/** Times one request is sent before its outcome is left for the settle phase. */
const MAX_ATTEMPTS = 5;
/** Per-request timeout, in milliseconds. */
const REQUEST_TIMEOUT_MS = 30_000;
/** Keys the key-value operations spread over. */
const KEY_SPACE = 200;

const runId = `${Date.now().toString(36)}`;
let sequence = 0;
const nextId = (kind) => `load-${runId}-${kind}-${(sequence += 1)}`;

/** Latencies in milliseconds and status counts, per operation kind. */
const metrics = new Map();
/** Server-side phase durations in milliseconds, from Server-Timing. */
const phases = new Map();

/**
 * Parses a Server-Timing header into { name: { dur, desc } }. Only the
 * shapes this server sends need to be understood.
 */
function parseServerTiming(header) {
  const entries = {};
  for (const part of (header ?? "").split(",")) {
    const [name, ...params] = part.trim().split(";");
    if (!name) continue;
    const entry = {};
    for (const param of params) {
      const [key, value = ""] = param.trim().split("=");
      entry[key] = key === "dur" ? Number(value) : value.replaceAll('"', "");
    }
    entries[name] = entry;
  }
  return entries;
}

function record(kind, startedAt, status) {
  const entry = metrics.get(kind) ?? { latencies: [], statuses: new Map() };
  entry.latencies.push(performance.now() - startedAt);
  entry.statuses.set(status, (entry.statuses.get(status) ?? 0) + 1);
  metrics.set(kind, entry);
}

/** Sends one request; a network failure counts as status 0. */
async function send(kind, method, path, { body, headers = {} } = {}) {
  const startedAt = performance.now();
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${path.startsWith("/admin/") ? adminToken : apiToken}`,
        ...headers,
      },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    const timing = parseServerTiming(response.headers.get("server-timing"));
    const route = timing.transfer?.desc;
    record(route ? `${kind}-${route}` : kind, startedAt, response.status);
    for (const phase of ["begin", "prepare", "finish"]) {
      const dur = timing[phase]?.dur;
      if (Number.isFinite(dur)) {
        const list = phases.get(phase) ?? [];
        list.push(dur);
        phases.set(phase, list);
      }
    }
    return { status: response.status, headers: response.headers, text };
  } catch {
    record(kind, startedAt, 0);
    return { status: 0, headers: new Headers(), text: "" };
  }
}

/** Sends the same request again while the answer is a 5xx or a failure. */
async function sendWithRetries(kind, method, path, init) {
  for (let attempt = 1; ; attempt++) {
    const response = await send(kind, method, path, init);
    const definite = response.status !== 0 && response.status < 500;
    if (definite || attempt === MAX_ATTEMPTS) {
      return { ...response, definite };
    }
  }
}

function json(value, headers = {}) {
  return {
    body: JSON.stringify(value),
    headers: { "content-type": "application/json", ...headers },
  };
}

const accounts = Array.from(
  { length: ACCOUNT_COUNT },
  (_, index) => `load-${runId}-acct-${index}`,
);
const bank = `load-${runId}-bank`;
/** Balance each account should have, from acknowledged transfers only. */
const expected = new Map(accounts.map((account) => [account, FUNDING]));
/** Transfers whose outcome the client never learned. */
const unsettled = [];
const counterKey = `load-${runId}-counter`;
let acknowledgedIncrements = 0;

function applyTransfer(transfer) {
  expected.set(transfer.from, expected.get(transfer.from) - transfer.amount);
  expected.set(transfer.to, expected.get(transfer.to) + transfer.amount);
}

function sendTransfer(transfer) {
  return sendWithRetries(
    "transfer",
    "POST",
    "/ledger/transfers",
    json(
      {
        fromAccount: transfer.from,
        toAccount: transfer.to,
        amount: transfer.amount,
      },
      { "idempotency-key": transfer.id },
    ),
  );
}

async function setUp() {
  const created = await sendWithRetries(
    "setup",
    "PUT",
    `/ledger/accounts/${bank}`,
    json({ kind: "system" }),
  );
  if (!created.definite || created.status >= 400) {
    throw new Error(`cannot create accounts: status ${created.status}`);
  }
  for (const account of accounts) {
    await sendWithRetries(
      "setup",
      "PUT",
      `/ledger/accounts/${account}`,
      json({}),
    );
    const funded = await sendWithRetries(
      "setup",
      "POST",
      "/ledger/transfers",
      json(
        { fromAccount: bank, toAccount: account, amount: FUNDING },
        { "idempotency-key": `load-${runId}-fund-${account}` },
      ),
    );
    if (funded.status !== 200 && funded.status !== 201) {
      throw new Error(`cannot fund ${account}: status ${funded.status}`);
    }
  }
  await sendWithRetries("setup", "PUT", `/kv/${counterKey}`, { body: "0" });
}

const pick = (list) => list[Math.floor(Math.random() * list.length)];

async function doTransfer() {
  const from = pick(accounts);
  let to = pick(accounts);
  while (to === from) {
    to = pick(accounts);
  }
  const transfer = {
    id: nextId("transfer"),
    from,
    to,
    amount: 1 + Math.floor(Math.random() * MAX_TRANSFER),
  };
  const response = await sendTransfer(transfer);
  if (!response.definite) {
    unsettled.push(transfer);
  } else if (response.status === 200 || response.status === 201) {
    applyTransfer(transfer);
  }
}

/** Read, add one, write back if unchanged; give up quietly on a conflict. */
async function doIncrement() {
  const read = await sendWithRetries("kv-read", "GET", `/kv/${counterKey}`);
  if (read.status !== 200) {
    return;
  }
  const write = await sendWithRetries(
    "kv-increment",
    "PUT",
    `/kv/${counterKey}`,
    {
      body: String(Number(read.text) + 1),
      headers: {
        "if-match": read.headers.get("etag"),
        "idempotency-key": nextId("increment"),
      },
    },
  );
  if (write.status === 200) {
    acknowledgedIncrements += 1;
  }
}

/** Keys sit under a few hash tags, so they can be listed per tag. */
const TAGS = 8;
const tagOf = (group) => `{load-${runId}-g${group}}`;
const randomKey = () => {
  const index = Math.floor(Math.random() * KEY_SPACE);
  return `${tagOf(index % TAGS)}:${index}`;
};
/** Answers that broke a promise of the API (order, prefix, request order). */
const anomalies = [];

/** One page of a tag's keys: must be in key order, all under the prefix. */
async function doList() {
  const prefix = `${tagOf(Math.floor(Math.random() * TAGS))}:`;
  const response = await sendWithRetries(
    "kv-list",
    "GET",
    `/kv?prefix=${encodeURIComponent(prefix)}&limit=50`,
  );
  if (response.status !== 200) return;
  const keys = JSON.parse(response.text).items.map((item) => item.key);
  const sorted = [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (
    keys.some((key) => !key.startsWith(prefix)) ||
    keys.join("\n") !== sorted.join("\n")
  ) {
    anomalies.push(`listing of ${prefix} out of order or off prefix`);
  }
}

/** Twenty keys from all over: answered in request order. */
async function doBatch() {
  const keys = Array.from({ length: 20 }, randomKey);
  const response = await sendWithRetries(
    "kv-batch",
    "POST",
    "/batch/get",
    json({ keys }),
  );
  if (response.status !== 200) return;
  const answered = JSON.parse(response.text).items.map((item) => item.key);
  if (answered.join("\n") !== keys.join("\n")) {
    anomalies.push("batch read answered out of request order");
  }
}

/** Two keys under different tags in one commit: a two-phase commit. */
async function doMultiSlotCommit() {
  const [a, b] = [randomKey(), randomKey()];
  if (a.split("}")[0] === b.split("}")[0]) return;
  const value = `both-${nextId("m")}`;
  await sendWithRetries(
    "kv-commit-2pc",
    "POST",
    "/transactions/commit",
    json(
      {
        writes: [
          { key: a, value },
          { key: b, value },
        ],
      },
      { "idempotency-key": nextId("commit") },
    ),
  );
}

async function client(deadline) {
  while (performance.now() < deadline) {
    const roll = Math.random();
    const key = randomKey();
    if (roll < 0.28) {
      await sendWithRetries(
        "kv-write",
        "PUT",
        `/kv/${encodeURIComponent(key)}`,
        {
          body: `value-${nextId("v")}`,
        },
      );
    } else if (roll < 0.53) {
      await sendWithRetries("kv-read", "GET", `/kv/${encodeURIComponent(key)}`);
    } else if (roll < 0.58) {
      await doList();
    } else if (roll < 0.63) {
      await doBatch();
    } else if (roll < 0.67) {
      await doMultiSlotCommit();
    } else if (roll < 0.9) {
      await doTransfer();
    } else {
      await doIncrement();
    }
  }
}

function percentile(sorted, fraction) {
  return sorted[
    Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))
  ];
}

/** Prints one line per operation kind; returns the overall error rate. */
function report(elapsedSeconds) {
  let total = 0;
  let failed = 0;
  console.log(
    "operation       count   rps    p50ms   p95ms   p99ms   statuses",
  );
  for (const [kind, { latencies, statuses }] of [...metrics].sort()) {
    const sorted = [...latencies].sort((a, b) => a - b);
    const count = sorted.length;
    const bad = [...statuses]
      .filter(([status]) => status === 0 || status >= 500)
      .reduce((sum, [, n]) => sum + n, 0);
    if (kind !== "setup") {
      total += count;
      failed += bad;
    }
    const cells = [
      kind.padEnd(14),
      String(count).padStart(6),
      (count / elapsedSeconds).toFixed(1).padStart(6),
      percentile(sorted, 0.5).toFixed(0).padStart(7),
      percentile(sorted, 0.95).toFixed(0).padStart(7),
      percentile(sorted, 0.99).toFixed(0).padStart(7),
      "  " +
        [...statuses]
          .sort(([a], [b]) => a - b)
          .map(([status, n]) => `${status}:${n}`)
          .join(" "),
    ];
    console.log(cells.join(" "));
    summary[kind] = {
      count,
      rps: count / elapsedSeconds,
      p50: percentile(sorted, 0.5),
      p95: percentile(sorted, 0.95),
      p99: percentile(sorted, 0.99),
      statuses: Object.fromEntries(statuses),
    };
  }
  if (phases.size > 0) {
    console.log("2pc phase (server) p50ms   p95ms   p99ms");
    for (const [phase, values] of phases) {
      const sorted = [...values].sort((a, b) => a - b);
      console.log(
        [
          `  ${phase}`.padEnd(18),
          percentile(sorted, 0.5).toFixed(0).padStart(6),
          percentile(sorted, 0.95).toFixed(0).padStart(7),
          percentile(sorted, 0.99).toFixed(0).padStart(7),
        ].join(" "),
      );
      summary[`2pc-${phase}`] = {
        count: sorted.length,
        p50: percentile(sorted, 0.5),
        p95: percentile(sorted, 0.95),
        p99: percentile(sorted, 0.99),
      };
    }
  }
  return total === 0 ? 0 : failed / total;
}

/** Results by operation kind, for budgets and --json. */
const summary = {};

async function verify() {
  const problems = [...new Set(anomalies)];

  // A transfer with an unknown outcome is asked about again with the same
  // key; the answer says whether it was applied.
  for (const transfer of unsettled) {
    const response = await sendTransfer(transfer);
    if (response.status === 200 || response.status === 201) {
      applyTransfer(transfer);
    } else if (response.status !== 422) {
      problems.push(
        `transfer ${transfer.id} never settled (${response.status})`,
      );
    }
  }

  for (const account of accounts) {
    const response = await sendWithRetries(
      "verify",
      "GET",
      `/ledger/accounts/${account}`,
    );
    const balance =
      response.status === 200 ? JSON.parse(response.text).balance : null;
    if (balance !== expected.get(account)) {
      problems.push(
        `${account}: balance ${balance}, expected ${expected.get(account)}`,
      );
    }
  }

  const counter = await sendWithRetries("verify", "GET", `/kv/${counterKey}`);
  if (Number(counter.text) !== acknowledgedIncrements) {
    problems.push(
      `counter is ${counter.text}, expected ${acknowledgedIncrements} acknowledged increments`,
    );
  }

  const audit = await sendWithRetries(
    "verify",
    "GET",
    "/admin/audit?deep=true",
  );
  const verdict = audit.status === 200 ? JSON.parse(audit.text) : null;
  if (verdict === null) {
    problems.push(`audit failed with status ${audit.status}`);
  } else if (!verdict.consistent) {
    problems.push(
      `audit: balanceSum=${verdict.balanceSum} pendingHolds=${verdict.pendingHolds} ` +
        `unpaired=${JSON.stringify(verdict.unpairedTransfers)} truncated=${verdict.truncated}`,
    );
  }
  return problems;
}

console.log(
  `load: ${CONCURRENCY} clients for ${DURATION_SECONDS}s against ${baseUrl}, ${ACCOUNT_COUNT} accounts`,
);
await setUp();
const startedAt = performance.now();
const deadline = startedAt + DURATION_SECONDS * 1_000;
await Promise.all(Array.from({ length: CONCURRENCY }, () => client(deadline)));
const elapsedSeconds = (performance.now() - startedAt) / 1_000;

const problems = await verify();
const errorRate = report(elapsedSeconds);
console.log(
  `load: error rate ${(errorRate * 100).toFixed(2)}% (allowed ${(MAX_ERROR_RATE * 100).toFixed(2)}%), ` +
    `${unsettled.length} transfers needed settling, ${acknowledgedIncrements} increments`,
);
if (errorRate > MAX_ERROR_RATE) {
  problems.push(`error rate ${errorRate} is above ${MAX_ERROR_RATE}`);
}
for (const budget of BUDGETS) {
  const measured = summary[budget.kind]?.[budget.quantile];
  if (measured === undefined) {
    problems.push(
      `budget ${budget.kind}:${budget.quantile}: no such measurements`,
    );
  } else if (measured > budget.ms) {
    problems.push(
      `${budget.kind} ${budget.quantile} is ${measured.toFixed(0)}ms, over its budget of ${budget.ms}ms`,
    );
  } else {
    console.log(
      `load: ${budget.kind} ${budget.quantile} ${measured.toFixed(0)}ms within ${budget.ms}ms`,
    );
  }
}
if (JSON_REPORT) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(
    JSON_REPORT,
    JSON.stringify(
      {
        at: new Date().toISOString(),
        elapsedSeconds,
        errorRate,
        operations: summary,
        problems,
      },
      null,
      2,
    ),
  );
}
for (const problem of problems) {
  console.error(`load: FAILED: ${problem}`);
}
if (problems.length === 0) {
  console.log("load: all invariants hold");
}
process.exit(problems.length === 0 ? 0 : 1);
