// Smoke test: exercises a DEPLOYED stratadb Worker over real HTTP.
//
// Usage:
//   SMOKE_URL=https://... SMOKE_API_TOKEN=... node scripts/smoke.mjs
//   SMOKE_URL=https://... SMOKE_API_TOKEN=... node scripts/smoke.mjs --read-only
//
// The full run writes data (a key and a few ledger accounts, all named after
// this run) and is meant for staging. `--read-only` checks only liveness and
// authentication and is safe to run against production.
//
// Every write is idempotent, so re-running a failed job is always safe.
// Exits with a non-zero status on the first failed check.

/** How many times to poll /health while a new deployment propagates. */
const HEALTH_ATTEMPTS = 10;
/** Pause between health polls, in milliseconds. */
const HEALTH_RETRY_DELAY_MS = 3_000;
/** Per-request timeout, in milliseconds. */
const REQUEST_TIMEOUT_MS = 15_000;

const baseUrl = requireEnv("SMOKE_URL").replace(/\/+$/, "");
const apiToken = requireEnv("SMOKE_API_TOKEN");
const readOnly = process.argv.includes("--read-only");

// Unique per workflow run and attempt, so runs never collide and a re-run
// of the same attempt reuses (idempotently) the same names.
const runId = `${process.env.GITHUB_RUN_ID ?? Date.now()}-${process.env.GITHUB_RUN_ATTEMPT ?? 1}`;

/** Reads a required environment variable or exits with a clear message. */
function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`smoke: the ${name} environment variable is required`);
    process.exit(2);
  }
  return value;
}

/** Throws with a readable message when a check fails. */
function check(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/** Sends a request. `anonymous` omits the bearer token. */
async function request(method, path, { body, headers = {}, anonymous } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(anonymous ? {} : { authorization: `Bearer ${apiToken}` }),
      ...headers,
    },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text };
}

function sendJson(method, path, value, headers = {}) {
  return request(method, path, {
    body: JSON.stringify(value),
    headers: { "content-type": "application/json", ...headers },
  });
}

/** Checks the status of a response and returns its parsed JSON body. */
function expectStatus(response, allowed, what) {
  check(
    allowed.includes(response.status),
    `${what}: expected status ${allowed.join(" or ")}, got ${response.status}: ${response.text}`,
  );
  return response.text === "" ? null : JSON.parse(response.text);
}

async function waitForHealth() {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await request("GET", "/health", { anonymous: true });
      if (response.status === 200) {
        return;
      }
      console.log(`smoke: /health answered ${response.status}`);
    } catch (error) {
      console.log(`smoke: /health failed: ${error.message}`);
    }
    check(attempt < HEALTH_ATTEMPTS, "the Worker never became healthy");
    await new Promise((resolve) => setTimeout(resolve, HEALTH_RETRY_DELAY_MS));
  }
}

async function checkAuthentication() {
  const anonymous = await request("GET", "/", { anonymous: true });
  check(anonymous.status === 401, "a request without a token must get 401");
  const authenticated = await request("GET", "/");
  expectStatus(authenticated, [200], "authenticated GET /");
}

async function checkKeyValue() {
  const path = `/kv/${encodeURIComponent(`smoke/${runId}`)}`;
  const value = `smoke value ${runId}`;
  expectStatus(
    await request("PUT", path, { body: value }),
    [200, 201],
    "kv put",
  );
  const read = await request("GET", path);
  check(
    read.status === 200 && read.text === value,
    "kv get must return the value that was put",
  );
  expectStatus(await request("DELETE", path), [204], "kv delete");
  expectStatus(await request("GET", path), [404], "kv get after delete");
}

async function checkShardMap() {
  const status = expectStatus(
    await request("GET", "/admin/shard-map"),
    [200],
    "read shard map",
  );
  check(status.map.version >= 1, "the shard map must have a version");
  check(status.map.slots.length === 256, "the shard map must cover 256 slots");
}

// Transfers are not exercised here yet: two arbitrary accounts usually live
// on different shards, and cross-shard transfers arrive with the
// transaction coordinator. Until then this checks account routing only.
async function checkLedger() {
  const accounts = [`smoke-${runId}-alice`, `smoke-${runId}-bob`];
  for (const account of accounts) {
    const path = `/ledger/accounts/${account}`;
    expectStatus(await sendJson("PUT", path, {}), [200, 201], "create account");
    const read = expectStatus(
      await request("GET", path),
      [200],
      "read account",
    );
    check(read.balance === 0, "a new account must have a zero balance");
  }
}

const steps = [
  ["health", waitForHealth],
  ["authentication", checkAuthentication],
  ...(readOnly
    ? []
    : [
        ["shard map", checkShardMap],
        ["key-value", checkKeyValue],
        ["ledger", checkLedger],
      ]),
];

try {
  for (const [name, step] of steps) {
    await step();
    console.log(`smoke: ${name} ok`);
  }
  console.log(`smoke: all checks passed against ${baseUrl}`);
} catch (error) {
  console.error(`smoke: FAILED: ${error.message}`);
  process.exit(1);
}
