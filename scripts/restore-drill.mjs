// Restore drill: proves that every shard can be rebuilt from its backup in
// R2, against a DEPLOYED stratadb Worker.
//
// Usage:
//   DRILL_URL=https://... DRILL_ADMIN_TOKEN=... node scripts/restore-drill.mjs
//
// For each shard in the shard map:
//   1. take a digest of the live shard (its LSN and a hash of every table);
//   2. wait until R2 holds the log up to that LSN;
//   3. restore the backup, as of that LSN, into a scratch copy named
//      drill-<shard>-<run>;
//   4. take the copy's digest; it must equal the live one exactly;
//   5. discard the copy, whatever happened.
//
// No live shard is written to. The copies sit outside the shard map, take
// no traffic, are inert, and are deleted again. The digest in step 1 reads
// every row of the shard, which serves nothing else for that moment: run
// the drill at a quiet time.
//
// Exits non-zero when any shard fails to restore or does not match.

/** How long to wait for a shard's log to reach R2, in milliseconds. */
const SHIP_DEADLINE_MS = 60_000;
/** Pause between checks of the shipped LSN, in milliseconds. */
const SHIP_POLL_MS = 2_000;
/** Per-request timeout, in milliseconds. A restore can take a while. */
const REQUEST_TIMEOUT_MS = 300_000;

const baseUrl = requireEnv("DRILL_URL").replace(/\/+$/, "");
const adminToken = requireEnv("DRILL_ADMIN_TOKEN");
const runId = `${process.env.GITHUB_RUN_ID ?? Date.now()}-${process.env.GITHUB_RUN_ATTEMPT ?? 1}`;

/** Reads a required environment variable or exits with a clear message. */
function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    console.error(
      `restore drill: the ${name} environment variable is required`,
    );
    process.exit(2);
  }
  return value;
}

/** Calls an operator route; returns the status and parsed JSON body. */
async function admin(method, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${adminToken}`,
      "x-stratadb-caller": "restore-drill",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    // Not JSON (an edge error page, say); reported through `text`.
  }
  return { status: response.status, json, text };
}

/** Like admin(), but throws unless the status is `expected`. */
async function expectAdmin(expected, method, path, body) {
  const result = await admin(method, path, body);
  if (result.status !== expected) {
    throw new Error(
      `${method} ${path} answered ${result.status}, expected ${expected}: ${result.text.slice(0, 300)}`,
    );
  }
  return result.json;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until every change up to `lsn` of `shard` is in R2. */
async function waitForShipping(shard, lsn) {
  const deadline = Date.now() + SHIP_DEADLINE_MS;
  for (;;) {
    const { status } = await expectAdmin(
      200,
      "GET",
      `/admin/shards/${shard}/backup`,
    );
    if (status.shippedLsn >= lsn) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `${shard}: R2 has the log up to LSN ${status.shippedLsn}, not ${lsn}, after ${SHIP_DEADLINE_MS / 1000}s; is shipping failing?`,
      );
    }
    await sleep(SHIP_POLL_MS);
  }
}

/** Runs the drill for one shard. Returns a result line for the summary. */
async function drill(shard) {
  const started = Date.now();
  const live = (
    await expectAdmin(200, "GET", `/admin/shards/${shard}/backup?digest=true`)
  ).digest;
  if (live.lsn === 0) {
    return { shard, ok: true, note: "no data yet; nothing to restore" };
  }
  await waitForShipping(shard, live.lsn);
  const copy = `drill-${shard}-${runId}`;
  try {
    const report = await expectAdmin(
      200,
      "POST",
      `/admin/shards/${copy}/restore`,
      { from: shard, lsn: live.lsn },
    );
    const restored = (
      await expectAdmin(200, "GET", `/admin/shards/${copy}/backup?digest=true`)
    ).digest;
    const mismatched = Object.keys({ ...live.tables, ...restored.tables })
      .filter(
        (table) =>
          JSON.stringify(live.tables[table]) !==
          JSON.stringify(restored.tables[table]),
      )
      .map(
        (table) =>
          `${table} (live ${JSON.stringify(live.tables[table])}, restored ${JSON.stringify(restored.tables[table])})`,
      );
    const rows = Object.values(live.tables).reduce(
      (sum, table) => sum + table.rows,
      0,
    );
    const ok = restored.lsn === live.lsn && mismatched.length === 0;
    return {
      shard,
      ok,
      note: ok
        ? `LSN ${live.lsn}, ${rows} rows, snapshot ${report.snapshotStartLsn ?? "none"} + ${report.replayedRecords} log records, ${((Date.now() - started) / 1000).toFixed(1)}s`
        : `restored to LSN ${restored.lsn} (live ${live.lsn}); differing tables: ${mismatched.join(", ") || "none"}`,
    };
  } finally {
    const discarded = await admin("DELETE", `/admin/shards/${copy}/restore`);
    if (discarded.status !== 204 && discarded.status !== 400) {
      // 400 means there was no copy to discard (the restore never began).
      console.error(
        `restore drill: could not discard ${copy} (${discarded.status}); delete it with DELETE /admin/shards/${copy}/restore`,
      );
    }
  }
}

const { map } = await expectAdmin(200, "GET", "/admin/shard-map");
const shards = [...new Set(map.slots)].sort();
console.log(`restore drill ${runId}: ${shards.length} shards`);

let failures = 0;
for (const shard of shards) {
  let result;
  try {
    result = await drill(shard);
  } catch (error) {
    result = { shard, ok: false, note: error.message };
  }
  if (!result.ok) {
    failures += 1;
  }
  console.log(`${result.ok ? "ok  " : "FAIL"} ${result.shard}: ${result.note}`);
}

if (failures > 0) {
  console.error(`restore drill: ${failures} of ${shards.length} shards failed`);
  process.exit(1);
}
console.log("restore drill: every shard restored exactly");
