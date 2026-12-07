// Deletes a throwaway deployment and everything it stored: the Worker
// (with its Durable Objects), its KV namespaces and its R2 buckets. Safe to
// run when some or all of it is already gone.
//
// Usage:
//   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node scripts/teardown.mjs [prefix] [--before-deploy]
//
// --before-deploy: a deploy follows at once. R2 refuses to create a bucket
// under a name deleted less than a minute ago, so after deleting a bucket
// this waits that minute out.
//
// The prefix names the deployment, and must be one of THROWAWAY: the
// load test's ("loadtest" environment in wrangler.jsonc) or the deploy
// guide check's. It only ever touches resources whose names start with it;
// production's are named stratadb-production* and cannot match.

const THROWAWAY = ["stratadb-loadtest", "stratadb-guide"];
const args = process.argv.slice(2);
const BEFORE_DEPLOY = args.includes("--before-deploy");
const PREFIX = args.find((arg) => !arg.startsWith("--")) ?? "stratadb-loadtest";
/** How long R2 blocks re-creating a deleted bucket's name, with margin. */
const BUCKET_NAME_REUSE_MS = 65_000;
let deletedBucket = false;
if (!THROWAWAY.includes(PREFIX)) {
  console.error(
    `teardown: ${PREFIX} is not a throwaway deployment (${THROWAWAY.join(", ")})`,
  );
  process.exit(2);
}
const WORKER = PREFIX;

const token = requireEnv("CLOUDFLARE_API_TOKEN");
const account = requireEnv("CLOUDFLARE_ACCOUNT_ID");
const base = `https://api.cloudflare.com/client/v4/accounts/${account}`;

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`teardown: the ${name} environment variable is required`);
    process.exit(2);
  }
  return value;
}

/** Calls the API; returns the parsed body, or null for a 404. */
// Times a request is sent while Cloudflare answers 429 (R2 does, for
// "concurrent request rate for the same object", while a bucket is
// emptied), and the pause before each new attempt, doubled each time.
const RATE_LIMIT_ATTEMPTS = 6;
const RATE_LIMIT_PAUSE_MS = 2_000;

async function api(method, path, { query, body } = {}) {
  const url = new URL(`${base}${path}`);
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value !== undefined) url.searchParams.set(name, String(value));
  }
  let response;
  for (let attempt = 1; ; attempt++) {
    response = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status !== 429 || attempt >= RATE_LIMIT_ATTEMPTS) break;
    await response.body?.cancel();
    await new Promise((resolve) =>
      setTimeout(resolve, RATE_LIMIT_PAUSE_MS * 2 ** (attempt - 1)),
    );
  }
  if (response.status === 404) return null;
  const json = await response.json().catch(() => null);
  if (!response.ok || json?.success === false) {
    throw new Error(
      `${method} ${path} answered ${response.status}: ${JSON.stringify(json?.errors ?? json)}`,
    );
  }
  return json;
}

function guard(name) {
  if (!name.startsWith(PREFIX)) {
    throw new Error(`refusing to delete ${name}: not named ${PREFIX}*`);
  }
}

async function deleteWorker() {
  guard(WORKER);
  // force: the Worker defines Durable Object classes; they go with it.
  const deleted = await api("DELETE", `/workers/scripts/${WORKER}`, {
    query: { force: true },
  });
  console.log(
    deleted === null ? `worker ${WORKER}: none` : `worker ${WORKER}: deleted`,
  );
}

async function deleteKvNamespaces() {
  const doomed = [];
  for (let page = 1; ; page++) {
    const listed = await api("GET", "/storage/kv/namespaces", {
      query: { page, per_page: 100 },
    });
    const namespaces = listed?.result ?? [];
    doomed.push(...namespaces.filter((ns) => ns.title.startsWith(PREFIX)));
    if (namespaces.length < 100) break;
  }
  for (const namespace of doomed) {
    guard(namespace.title);
    await api("DELETE", `/storage/kv/namespaces/${namespace.id}`);
    console.log(`kv namespace ${namespace.title}: deleted`);
  }
  if (doomed.length === 0) console.log("kv namespaces: none");
}

// Times the bucket is emptied and deleted again when objects keep landing
// in it: a Durable Object of the Worker just deleted can still be writing
// its last log batch for a few seconds.
const BUCKET_ATTEMPTS = 6;
const BUCKET_PAUSE_MS = 5_000;

/** Every bucket named PREFIX*: deploys may name them automatically. */
async function deleteBuckets() {
  const listed = await api("GET", "/r2/buckets", {
    query: { name_contains: PREFIX, per_page: 1000 },
  });
  const names = (listed?.result?.buckets ?? [])
    .map((bucket) => bucket.name)
    .filter((name) => name.startsWith(PREFIX));
  for (const name of names) await deleteBucket(name);
  if (names.length === 0) console.log("buckets: none");
}

async function deleteBucket(BUCKET) {
  guard(BUCKET);
  let objects = 0;
  for (let attempt = 1; ; attempt++) {
    for (;;) {
      // Always the first page: what was listed is deleted before listing again.
      const listed = await api("GET", `/r2/buckets/${BUCKET}/objects`, {
        query: { per_page: 1000 },
      });
      if (listed === null) {
        console.log(`bucket ${BUCKET}: none`);
        return;
      }
      const keys = (listed.result ?? []).map((object) => object.key);
      if (keys.length === 0) break;
      await api("DELETE", `/r2/buckets/${BUCKET}/objects`, { body: keys });
      objects += keys.length;
    }
    try {
      await api("DELETE", `/r2/buckets/${BUCKET}`);
      console.log(`bucket ${BUCKET}: deleted, with ${objects} objects`);
      deletedBucket = true;
      return;
    } catch (error) {
      if (attempt >= BUCKET_ATTEMPTS || !/not empty/i.test(error.message)) {
        throw error;
      }
      console.log(`bucket ${BUCKET}: written to since it was emptied; again`);
      await new Promise((resolve) => setTimeout(resolve, BUCKET_PAUSE_MS));
    }
  }
}

// The Worker first, so nothing writes to the storage while it is deleted.
let failed = false;
for (const step of [deleteWorker, deleteKvNamespaces, deleteBuckets]) {
  try {
    await step();
  } catch (error) {
    failed = true;
    console.error(`teardown: ${error.message}`);
  }
}
if (!failed && deletedBucket && BEFORE_DEPLOY) {
  console.log("waiting a minute: R2 blocks re-using a deleted bucket's name");
  await new Promise((resolve) => setTimeout(resolve, BUCKET_NAME_REUSE_MS));
}
if (failed) {
  console.error("teardown: some resources are left; run it again");
  process.exit(1);
}
