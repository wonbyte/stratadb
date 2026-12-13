// Smoke test: exercises a DEPLOYED stratadb Worker over real HTTP.
//
// Usage:
//   SMOKE_URL=https://... SMOKE_API_TOKEN=... SMOKE_ADMIN_TOKEN=... \
//     node scripts/smoke.mjs [--read-only]
//
// `--read-only` checks liveness, authentication (including that the data
// token cannot open operator routes), the shard map and backup status,
// without writing any test data or scanning whole shards: this is the only
// run allowed against a deployment with real data, after every deploy. The
// full run also writes keys (deleted again) and ledger accounts
// (permanent) and runs the cluster audit, and is meant for local
// development or a deployment that holds no real data yet.
//
// Every write is idempotent, so re-running a failed job is always safe.
// Exits with a non-zero status on the first failed check.

/**
 * Consecutive healthy answers required before the checks start. A new
 * address (a custom domain, or a workers.dev one) takes a little while to
 * reach every Cloudflare location: until it has, some requests are answered 404 by the edge
 * without reaching the Worker at all. One healthy answer is not enough to
 * know it has settled; ten in a row, three seconds apart (half a minute of
 * uninterrupted health), has been in practice. A first deploy after the
 * Worker was deleted and re-created needed more than five.
 */
const HEALTH_STREAK = 10;
/** How long to keep polling /health before giving up, in milliseconds. */
const HEALTH_DEADLINE_MS = 180_000;
/** Pause between health polls, in milliseconds. */
const HEALTH_RETRY_DELAY_MS = 3_000;
/** Per-request timeout, in milliseconds. */
const REQUEST_TIMEOUT_MS = 15_000;

const baseUrl = requireEnv("SMOKE_URL").replace(/\/+$/, "");
const apiToken = requireEnv("SMOKE_API_TOKEN");
const adminToken = requireEnv("SMOKE_ADMIN_TOKEN");
const readOnly = process.argv.includes("--read-only");

// Unique per run (or per CI run and attempt, when GITHUB_RUN_ID is set), so
// runs never collide and a re-run of the same attempt reuses
// (idempotently) the same names.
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

/** Operator routes take the admin token; everything else the API token. */
function tokenFor(path) {
  return path.startsWith("/admin/") ? adminToken : apiToken;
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
      ...(anonymous ? {} : { authorization: `Bearer ${tokenFor(path)}` }),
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
  const deadline = Date.now() + HEALTH_DEADLINE_MS;
  let streak = 0;
  for (;;) {
    try {
      const response = await request("GET", "/health", { anonymous: true });
      streak = response.status === 200 ? streak + 1 : 0;
      if (response.status !== 200) {
        console.log(`smoke: /health answered ${response.status}`);
      }
    } catch (error) {
      streak = 0;
      console.log(`smoke: /health failed: ${error.message}`);
    }
    if (streak >= HEALTH_STREAK) {
      return;
    }
    check(Date.now() < deadline, "the Worker never became healthy");
    await new Promise((resolve) => setTimeout(resolve, HEALTH_RETRY_DELAY_MS));
  }
}

async function checkAuthentication() {
  const anonymous = await request("GET", "/", { anonymous: true });
  // 401 comes from the Worker; 403 comes from the zone's WAF rule, which
  // blocks requests without an Authorization header before they reach it.
  check(
    anonymous.status === 401 || anonymous.status === 403,
    `a request without a token must get 401 or 403, got ${anonymous.status}: ${anonymous.text.slice(0, 200)}`,
  );
  const authenticated = await request("GET", "/");
  expectStatus(authenticated, [200], "authenticated GET /");
  // The data token must not open operator routes.
  const wrongScope = await fetch(`${baseUrl}/admin/shard-map`, {
    headers: { authorization: `Bearer ${apiToken}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  await wrongScope.text();
  check(
    wrongScope.status === 401,
    `the API token must not open /admin routes, got ${wrongScope.status}`,
  );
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

// Read-only: the cluster's own invariant checker must report it sound.
// The deep check (every transfer paired) is left to the load test, since
// its cost grows with the size of the ledger.
async function checkAudit() {
  const audit = expectStatus(
    await request("GET", "/admin/audit"),
    [200],
    "cluster audit",
  );
  check(audit.balanceSum === 0, "all balances must sum to zero");
  check(
    audit.doublyOwnedSlots.length === 0,
    "no slot may be owned by two shards",
  );
  check(audit.consistent, "the cluster audit must report consistent");
}

// Read-only: confirms that a shard is logging changes and shipping them
// to R2. (Restores are not exercised by the smoke test.)
async function checkBackups() {
  const report = expectStatus(
    await request("GET", "/admin/shards/shard-0/backup"),
    [200],
    "backup status",
  );
  check(
    report.status.shippedLsn <= report.status.currentLsn,
    "a shard cannot have shipped more than it has logged",
  );
  check(
    report.digest === null,
    "the backup status must not compute a digest unless asked",
  );
}

// Whether the Cache API stores anything depends on the deployment, so this
// checks what must hold either way: reads are correct, the cache status is
// reported, and a writer never reads anything older than its own write.
async function checkReadPath() {
  const path = `/kv/${encodeURIComponent(`smoke-read/${runId}`)}`;
  const statuses = ["hit", "miss", "stale", "bypass"];

  expectStatus(await request("PUT", path, { body: "one" }), [200, 201], "put");
  for (let read = 0; read < 3; read++) {
    const response = await request("GET", path);
    check(response.text === "one", "a read must return the stored value");
    check(
      statuses.includes(response.headers.get("x-stratadb-cache")),
      "a read must report how it used the cache",
    );
  }

  const written = await request("PUT", path, { body: "two" });
  expectStatus(written, [200], "second put");
  const mine = written.headers.get("x-stratadb-snapshot");
  check(mine !== null, "a write must report its snapshot");
  const read = await request("GET", path, {
    headers: {
      "cache-control": "max-stale=30",
      "x-stratadb-min-snapshot": mine,
    },
  });
  check(
    read.text === "two",
    "a stale-tolerant read must still include the caller's own write",
  );
  expectStatus(await request("DELETE", path), [204], "cleanup delete");
}

async function checkConcurrencyControl() {
  // Unlike the ledger check, this one must start from keys that do not
  // exist, so its names are unique to this process, not just to the run.
  const unique = `${runId}-${Date.now()}`;
  // The hash tag puts both keys in one slot, so they can share a commit.
  const tag = `{smoke-${unique}}`;
  const [a, b] = [`${tag}:a`, `${tag}:b`];
  const commit = (body, idempotencyKey) =>
    sendJson("POST", "/transactions/commit", body, {
      "idempotency-key": idempotencyKey,
    });

  const created = expectStatus(
    await commit(
      {
        writes: [
          { key: a, value: "1" },
          { key: b, value: "1" },
        ],
      },
      `smoke-${unique}-txn-1`,
    ),
    [200],
    "multi-key commit",
  );
  const view = expectStatus(
    await sendJson("POST", "/transactions/read", { keys: [a, b] }),
    [200],
    "snapshot read",
  );
  check(
    view.items.every((item) => item.value === "1"),
    "both keys of the commit must be readable",
  );
  check(view.snapshot >= created.snapshot, "snapshots must not go backwards");

  // A conditional write on a stale version must be refused.
  const path = `/kv/${encodeURIComponent(a)}`;
  const stale = `"${view.items[0].version}"`;
  expectStatus(
    await request("PUT", path, { body: "2", headers: { "if-match": stale } }),
    [200],
    "conditional put",
  );
  expectStatus(
    await request("PUT", path, { body: "3", headers: { "if-match": stale } }),
    [412],
    "conditional put on a stale version",
  );

  // A commit whose read set is out of date must be refused.
  const reads = view.items.map(({ key, version }) => ({ key, version }));
  expectStatus(
    await commit(
      { reads, writes: [{ key: b, value: "9" }] },
      `smoke-${unique}-txn-2`,
    ),
    [409],
    "commit with a stale read",
  );

  expectStatus(
    await commit(
      {
        writes: [
          { key: a, delete: true },
          { key: b, delete: true },
        ],
      },
      `smoke-${unique}-txn-3`,
    ),
    [200],
    "cleanup commit",
  );
}

// The accounts are named after the run, so they land on arbitrary shards:
// most runs exercise the cross-shard (two-phase commit) path, some the
// single-shard path. Both must give the same results.
async function checkLedger() {
  const bank = "smoke-bank";
  const alice = `smoke-${runId}-alice`;
  const bob = `smoke-${runId}-bob`;
  const accountPath = (id) => `/ledger/accounts/${id}`;

  expectStatus(
    await sendJson("PUT", accountPath(bank), { kind: "system" }),
    [200, 201],
    "create system account",
  );
  for (const account of [alice, bob]) {
    expectStatus(
      await sendJson("PUT", accountPath(account), {}),
      [200, 201],
      "create user account",
    );
  }

  const transfer = (id, fromAccount, toAccount, amount) =>
    sendJson(
      "POST",
      "/ledger/transfers",
      { fromAccount, toAccount, amount },
      { "idempotency-key": id },
    );

  expectStatus(
    await transfer(`smoke-${runId}-fund`, bank, alice, 100),
    [200, 201],
    "funding transfer",
  );
  expectStatus(
    await transfer(`smoke-${runId}-pay`, alice, bob, 40),
    [200, 201],
    "payment",
  );

  // The same request again must be a replay that moves no money.
  const replay = await transfer(`smoke-${runId}-pay`, alice, bob, 40);
  expectStatus(replay, [200], "replayed payment");
  check(
    replay.headers.get("idempotent-replayed") === "true",
    "a replay must carry Idempotent-Replayed: true",
  );

  const overdraft = await transfer(`smoke-${runId}-over`, alice, bob, 1_000);
  expectStatus(overdraft, [422], "overdraft");

  const aliceAccount = expectStatus(
    await request("GET", accountPath(alice)),
    [200],
    "read account",
  );
  const bobAccount = expectStatus(
    await request("GET", accountPath(bob)),
    [200],
    "read account",
  );
  check(aliceAccount.balance === 60, "alice must hold 60 after the payment");
  check(bobAccount.balance === 40, "bob must hold 40 after the payment");
}

// Read-only: the listing and batch routes answer, on keys nobody writes.
async function checkReadRoutes() {
  const tag = `{smoke-empty-${runId}}`;
  const listing = expectStatus(
    await request("GET", `/kv?prefix=${encodeURIComponent(`${tag}:`)}`),
    [200],
    "listing",
  );
  check(
    listing.items.length === 0 && listing.next === null,
    "a listing of an unused tag must be empty",
  );
  const batch = expectStatus(
    await sendJson("POST", "/batch/get", { keys: [`${tag}:a`, `${tag}:b`] }),
    [200],
    "batch get",
  );
  check(
    batch.items.length === 2 &&
      batch.items.every((item) => item.value === null),
    "a batch read of missing keys must answer each as missing",
  );
}

// Listings, batch reads, expiring keys, large values and a commit across
// two tags (two slots, so a two-phase commit).
async function checkKeyValueFeatures() {
  const unique = `${runId}-${Date.now()}`;
  const tag = `{smoke-list-${unique}}`;
  const keys = [`${tag}:1`, `${tag}:2`, `${tag}:3`];
  for (const key of keys) {
    expectStatus(
      await request("PUT", `/kv/${encodeURIComponent(key)}`, { body: key }),
      [201],
      "put for listing",
    );
  }
  const first = expectStatus(
    await request("GET", `/kv?prefix=${encodeURIComponent(`${tag}:`)}&limit=2`),
    [200],
    "listing page",
  );
  check(
    first.items.map((item) => item.key).join() === keys.slice(0, 2).join() &&
      first.next === keys[1],
    "a listing must page in key order",
  );
  const second = expectStatus(
    await request(
      "GET",
      `/kv?prefix=${encodeURIComponent(`${tag}:`)}&after=${encodeURIComponent(first.next)}&snapshot=${first.snapshot}`,
    ),
    [200],
    "listing second page",
  );
  check(
    second.items.length === 1 && second.next === null,
    "the last page must end the listing",
  );
  const batch = expectStatus(
    await sendJson("POST", "/batch/get", { keys: [keys[2], keys[0]] }),
    [200],
    "batch get",
  );
  check(
    batch.items.map((item) => item.value).join() === [keys[2], keys[0]].join(),
    "a batch read must answer in request order",
  );

  const expiring = `/kv/${encodeURIComponent(`smoke-ttl/${unique}`)}`;
  expectStatus(
    await request("PUT", expiring, {
      body: "soon gone",
      headers: { "x-stratadb-ttl": "1" },
    }),
    [201],
    "put with a TTL",
  );
  const live = await request("GET", expiring);
  check(
    live.status === 200 && live.headers.get("x-stratadb-expires-at") !== null,
    "a key with a TTL must say when it expires",
  );
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  expectStatus(await request("GET", expiring), [404], "read after expiry");

  const large = `/kv/${encodeURIComponent(`smoke-large/${unique}`)}`;
  const body = "x".repeat(200_000);
  expectStatus(
    await request("PUT", large, { body }),
    [201],
    "put a large value",
  );
  const read = await request("GET", large);
  check(
    read.status === 200 && read.text === body,
    "a large value must read back whole",
  );
  expectStatus(await request("DELETE", large), [204], "delete a large value");

  const [left, right] = [`{smoke-l-${unique}}:k`, `{smoke-r-${unique}}:k`];
  const committed = expectStatus(
    await sendJson(
      "POST",
      "/transactions/commit",
      {
        writes: [
          { key: left, value: "both" },
          { key: right, value: "both" },
        ],
      },
      { "idempotency-key": `smoke-${unique}-multi` },
    ),
    [200],
    "commit across slots",
  );
  check(
    Object.keys(committed.versions).length === 2,
    "a commit across slots must report both versions",
  );
  for (const key of [...keys, left, right]) {
    expectStatus(
      await request("DELETE", `/kv/${encodeURIComponent(key)}`),
      [204],
      "cleanup delete",
    );
  }
}

// The first group is cheap and only reads. The second writes test data:
// keys (which it deletes again) and ledger accounts (which it cannot
// delete), and runs the full audit.
const steps = [
  ["health", waitForHealth],
  ["authentication", checkAuthentication],
  ["shard map", checkShardMap],
  ["backups", checkBackups],
  ["listing and batch routes", checkReadRoutes],
  ...(readOnly
    ? []
    : [
        // The audit scans every account and entry of every shard, blocking
        // each shard while it runs. Fine on a test deployment; too costly
        // to run against a deployment with real data on every deploy.
        ["audit", checkAudit],
        ["key-value", checkKeyValue],
        ["read path", checkReadPath],
        ["concurrency control", checkConcurrencyControl],
        ["key-value features", checkKeyValueFeatures],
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
