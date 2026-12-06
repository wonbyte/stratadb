// Deletes the throwaway load-test deployment and everything it stored:
// the Worker (with its Durable Objects), its KV namespaces and its R2
// bucket. Safe to run when some or all of it is already gone.
//
// Usage:
//   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node scripts/teardown-loadtest.mjs
//
// It only ever touches resources named stratadb-loadtest*, the names the
// "loadtest" environment in wrangler.jsonc uses; production's are named
// stratadb-production* and cannot match.

const PREFIX = "stratadb-loadtest";
const WORKER = PREFIX;
const BUCKET = `${PREFIX}-backups`;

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
async function api(method, path, { query, body } = {}) {
  const url = new URL(`${base}${path}`);
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value !== undefined) url.searchParams.set(name, String(value));
  }
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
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
    throw new Error(`refusing to delete ${name}: not a load-test resource`);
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

async function deleteBucket() {
  guard(BUCKET);
  let objects = 0;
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
  await api("DELETE", `/r2/buckets/${BUCKET}`);
  console.log(`bucket ${BUCKET}: deleted, with ${objects} objects`);
}

// The Worker first, so nothing writes to the storage while it is deleted.
let failed = false;
for (const step of [deleteWorker, deleteKvNamespaces, deleteBucket]) {
  try {
    await step();
  } catch (error) {
    failed = true;
    console.error(`teardown: ${error.message}`);
  }
}
if (failed) {
  console.error("teardown: some resources are left; run it again");
  process.exit(1);
}
