// The agent contract, exercised end to end: the checks of
// scripts/agent-conformance.mjs and the scripted demo of
// scripts/playground.mjs, against a LOCAL Worker only (`npm run dev`).
//
// Kept apart from the two command-line scripts so that a test can run the
// very same steps against the Worker in vitest (test/e2e/agents-local.test.ts):
// a step that no longer matches the code fails the test, not a reader.
// Nothing here reads a file, the environment or the process: the caller
// passes the URL, a `fetch` and the admin token, and gets back what
// happened. No token is ever put in a message, a result or a narration.
//
// Both create their own clients (named `conf-<run>` / `pg-...-<run>`),
// keys under their own hash tag, and delete the clients when done. The
// keys stay, as any local data does.

/** The hosts these scripts accept: this machine, nothing else. */
export const LOCAL_HOSTS = ["localhost", "127.0.0.1"];

/**
 * The origin of `url`, when it names this machine; throws otherwise.
 * These scripts create clients, schemas and change sets and suspend a
 * client: never against a deployment.
 */
export function requireLocal(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("the URL is not a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("the URL must be http: or https:");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("the URL must not carry a user name or password");
  }
  if (!LOCAL_HOSTS.includes(parsed.hostname)) {
    throw new Error(
      `refusing ${parsed.hostname}: this runs only against a local Worker (${LOCAL_HOSTS.join(" or ")}), such as \`npm run dev\``,
    );
  }
  return parsed.origin;
}

/** A failed expectation: its message names statuses and codes only. */
class Mismatch extends Error {}

function must(condition, message) {
  if (!condition) {
    throw new Mismatch(message);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A short random id for this run's names. */
function runId() {
  return [...crypto.getRandomValues(new Uint8Array(3))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** The first 16 hex digits of the SHA-256 of `text` (the server's logRef). */
async function refOf(text) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

const enc = encodeURIComponent;

/** `/kv/<key>`, the key as one path segment. */
const kv = (key) => `/kv/${enc(key)}`;

/** An admin route's path for a key prefix, which may hold `/`. */
const prefixPath = (prefix) => prefix.split("/").map(enc).join("/");

/**
 * A caller with one token: `call(method, path, { json, body, headers })`
 * answers `{ status, headers, body }`, the body parsed as JSON when it
 * is JSON. Never follows a redirect. Also used by the agent evaluation
 * (test/support/agent-eval.ts).
 */
export function caller(origin, fetchFn, token) {
  return async (method, path, options = {}) => {
    const headers = new Headers(options.headers ?? {});
    headers.set("authorization", `Bearer ${token}`);
    let payload = options.body;
    if (options.json !== undefined) {
      headers.set("content-type", "application/json");
      payload = JSON.stringify(options.json);
    }
    const response = await fetchFn(
      new Request(`${origin}${path}`, {
        method,
        headers,
        body: payload,
        redirect: "manual",
      }),
    );
    const text = await response.text();
    let body = text;
    if (text !== "") {
      try {
        body = JSON.parse(text);
      } catch {
        // Not JSON (a value read back as text): kept as it is.
      }
    } else {
      body = null;
    }
    return { status: response.status, headers: response.headers, body };
  };
}

/** `answer`'s status is `status`, or a Mismatch naming both and its code. */
function expectStatus(answer, status, what) {
  const code =
    answer.body !== null && typeof answer.body === "object"
      ? answer.body.error
      : undefined;
  must(
    answer.status === status,
    `${what}: expected ${status}, got ${answer.status}${code === undefined ? "" : ` ${code}`}`,
  );
  return answer.body;
}

/** The standard error body: `{ error, reason, requestId, retryable, hint }`. */
function expectError(answer, status, code, what) {
  const body = expectStatus(answer, status, what);
  must(body !== null && typeof body === "object", `${what}: no JSON body`);
  must(body.error === code, `${what}: expected ${code}, got ${body.error}`);
  must(
    typeof body.reason === "string" && body.reason !== "",
    `${what}: no reason`,
  );
  must(
    typeof body.retryable === "boolean",
    `${what}: retryable is not a boolean`,
  );
  must(typeof body.hint === "string" && body.hint !== "", `${what}: no hint`);
  must(
    typeof body.requestId === "string" &&
      body.requestId === answer.headers.get("x-request-id"),
    `${what}: requestId does not match the x-request-id header`,
  );
  return body;
}

/** Asks `read` until `done(answer)`, for up to `ms`; the last answer. */
async function poll(read, done, ms = 10_000) {
  const until = Date.now() + ms;
  for (;;) {
    const answer = await read();
    if (done(answer) || Date.now() > until) {
      return answer;
    }
    await sleep(100);
  }
}

/** Creates a client with the admin token; its token. */
async function createClient(admin, request) {
  const answer = await admin("POST", "/admin/clients", { json: request });
  const body = expectStatus(answer, 201, `creating client ${request.name}`);
  return body.token;
}

// ---------------------------------------------------------------------------
// Conformance

/** The steps of the agent contract, in order. */
export const CONFORMANCE_STEPS = [
  "whoami",
  "dry run writes nothing",
  "idempotent retry",
  "schema violation shape",
  "error retryable and hint",
  "mcp tools/list",
  "change set staged",
  "lease and fence",
  "text search",
  "activity recorded",
];

/**
 * Runs the agent contract against the Worker at `url` (local only):
 * creates a narrow client for it, checks each step, and cleans up.
 * @param {{ url: string, fetch: (request: Request) => Promise<Response>,
 *   adminToken: string, onResult?: (result: object) => void }} options
 * @returns the results, `{ step, ok, detail }` per step.
 */
export async function runConformance({ url, fetch, adminToken, onResult }) {
  const origin = requireLocal(url);
  const admin = caller(origin, fetch, adminToken);
  const run = runId();
  const name = `conf-${run}`;
  const tag = `{conf-${run}}`;
  const reviewed = `${tag}:review:`;
  const typed = `${tag}:typed:`;
  const notes = `${tag}:notes:`;
  const results = [];
  const record = (step, ok, detail) => {
    const result = { step, ok, detail };
    results.push(result);
    onResult?.(result);
  };

  const token = await createClient(admin, {
    name,
    scope: { keys: [`${tag}:`], ledger: "none" },
    policy: { requireChangesets: { prefixes: [reviewed] } },
  });
  const agent = caller(origin, fetch, token);
  // What the activity step looks for: a write it sent, and a refusal.
  const sent = {
    requestId: `conf-${run}-put`,
    idempotencyKey: `conf-${run}-1`,
  };
  let changeset = null;
  let lease = null;
  let indexed = false;
  try {
    const schema = await admin("PUT", `/admin/schemas/${prefixPath(typed)}`, {
      json: {
        type: "object",
        required: ["n"],
        properties: { n: { type: "integer" } },
      },
    });
    expectStatus(schema, 200, "storing a key schema");

    const steps = {
      async whoami() {
        const body = expectStatus(
          await agent("GET", "/whoami"),
          200,
          "GET /whoami",
        );
        must(body.client === name, "whoami: not the client's name");
        must(body.auth === "client-token", `whoami: auth is ${body.auth}`);
        must(
          JSON.stringify(body.scope.keys) === JSON.stringify([`${tag}:`]),
          "whoami: the key scope is not the client's",
        );
        must(body.scope.readOnly === false, "whoami: readOnly is not false");
        must(
          typeof body.limits?.maxCommitWrites === "number",
          "whoami: no limits",
        );
        must(body.suspended === null, "whoami: suspended is not null");
        return `client ${body.client}, auth ${body.auth}, ${Object.keys(body.limits).length} limits`;
      },

      async "dry run writes nothing"() {
        const key = `${tag}:dry`;
        const body = expectStatus(
          await agent("PUT", kv(key), {
            body: "v",
            headers: {
              "x-stratadb-dry-run": "true",
              "idempotency-key": `conf-${run}-dry`,
            },
          }),
          200,
          "a dry-run PUT",
        );
        must(body.dryRun === true, "dry run: dryRun is not true");
        must(body.outcome === "created", `dry run: outcome ${body.outcome}`);
        const read = await agent("GET", kv(key));
        expectStatus(read, 404, "reading the dry-run key");
        // The key it named was not used: the same key writes for real.
        const real = await agent("PUT", kv(key), {
          body: "v",
          headers: { "idempotency-key": `conf-${run}-dry` },
        });
        expectStatus(real, 201, "the write after its dry run");
        return "200 dryRun: true, outcome created; the key stayed absent";
      },

      async "idempotent retry"() {
        const key = `${tag}:retry`;
        const put = () =>
          agent("PUT", kv(key), {
            body: "once",
            headers: {
              "idempotency-key": sent.idempotencyKey,
              "x-request-id": sent.requestId,
            },
          });
        const first = expectStatus(await put(), 201, "the first PUT");
        const again = await put();
        const second = expectStatus(again, 200, "the same PUT again");
        must(
          again.headers.get("idempotent-replayed") === "true",
          "retry: no Idempotent-Replayed: true",
        );
        must(
          second.version === first.version,
          "retry: a second version was written",
        );
        const other = await agent("PUT", kv(key), {
          body: "twice",
          headers: { "idempotency-key": sent.idempotencyKey },
        });
        expectError(
          other,
          409,
          "idempotency_conflict",
          "another body, same key",
        );
        return `201 then 200 replayed at version ${first.version}; another body 409 idempotency_conflict`;
      },

      async "schema violation shape"() {
        const key = `${typed}x`;
        const bad = (dryRun) =>
          agent("PUT", kv(key), {
            body: '{"n":"one"}',
            headers: dryRun ? { "x-stratadb-dry-run": "true" } : {},
          });
        // A schema reaches every isolate within about 90 s; locally, at
        // once. A dry run asks without writing, so nothing lands meanwhile.
        await poll(
          () => bad(true),
          (a) => a.status === 422,
        );
        const body = expectError(
          await bad(false),
          422,
          "schema_violation",
          "a value against its schema",
        );
        must(body.retryable === false, "schema_violation is retryable");
        must(
          Array.isArray(body.violations) &&
            body.violations.some(
              (v) => v.path === "/n" && v.keyword === "type",
            ),
          "schema_violation: no violation at /n for keyword type",
        );
        must(
          !JSON.stringify(body).includes('"one"'),
          "schema_violation: the value is quoted",
        );
        expectStatus(await agent("GET", kv(key)), 404, "the refused key");
        const ok = await agent("PUT", kv(key), { body: '{"n":1}' });
        expectStatus(ok, 201, "a value that matches");
        return "422 schema_violation, violations [{ path: /n, keyword: type }], nothing written";
      },

      async "error retryable and hint"() {
        const outside = await agent("PUT", kv(`{elsewhere-${run}}:x`), {
          body: "v",
        });
        const body = expectError(
          outside,
          403,
          "forbidden",
          "a key outside scope",
        );
        must(body.retryable === false, "forbidden is retryable");
        const reviewedWrite = await agent("PUT", kv(`${reviewed}direct`), {
          body: "v",
        });
        const refused = expectError(
          reviewedWrite,
          403,
          "changeset_required",
          "a direct write under review",
        );
        must(refused.retryable === false, "changeset_required is retryable");
        return "403 forbidden and 403 changeset_required: retryable false, each with a hint";
      },

      async "mcp tools/list"() {
        const answer = await agent("POST", "/mcp", {
          json: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        });
        const body = expectStatus(answer, 200, "tools/list");
        const tools = body.result?.tools ?? [];
        const names = new Set(tools.map((tool) => tool.name));
        for (const tool of [
          "whoami",
          "kv_put",
          "changeset_propose",
          "lease_acquire",
          "queue_claim",
          "my_activity",
          "kv_undo",
        ]) {
          must(names.has(tool), `tools/list: no ${tool}`);
        }
        must(
          tools.every((tool) => typeof tool.inputSchema === "object"),
          "tools/list: a tool without an inputSchema",
        );
        const call = await agent("POST", "/mcp", {
          json: {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "whoami", arguments: {} },
          },
        });
        const result = expectStatus(call, 200, "tools/call whoami").result;
        must(
          result?.isError !== true &&
            result?.structuredContent?.client === name,
          "tools/call whoami: not the client",
        );
        return `${tools.length} tools; tools/call whoami answers the client`;
      },

      async "change set staged"() {
        const body = expectStatus(
          await agent("POST", "/changesets", {
            json: { writes: [{ key: `${reviewed}limit`, value: "10" }] },
            headers: { "idempotency-key": `conf-${run}-cs` },
          }),
          201,
          "POST /changesets",
        );
        changeset = body.id;
        must(body.status === "pending", `change set: status ${body.status}`);
        must(
          body.diff?.[0]?.change === "created",
          "change set: the diff does not show the key created",
        );
        const status = expectStatus(
          await agent("GET", `/changesets/${enc(body.id)}`),
          200,
          "GET /changesets/<id>",
        );
        must(status.status === "pending", "change set: not pending");
        expectStatus(
          await agent("GET", kv(`${reviewed}limit`)),
          404,
          "the staged key",
        );
        return "201 pending with a diff (created); nothing written";
      },

      async "lease and fence"() {
        const name = `${tag}:lease`;
        const key = `${tag}:fenced`;
        const acquire = (holder, ttlMs) =>
          agent("POST", `/leases/${enc(name)}/acquire`, {
            json: { holder, ttlMs },
          });
        const fenced = (token, value) =>
          agent("PUT", kv(key), {
            body: value,
            headers: { "x-stratadb-fence": `${enc(name)}=${token}` },
          });
        const first = expectStatus(await acquire("a", 1_000), 200, "acquire");
        expectStatus(await fenced(first.token, "a"), 201, "a fenced write");
        const held = expectError(
          await acquire("b", 1_000),
          409,
          "lease_held",
          "acquiring a held lease",
        );
        must(held.retryable === true, "lease_held is not retryable");
        await sleep(Math.max(0, first.expiresAt - Date.now()) + 150);
        const second = expectStatus(
          await poll(
            () => acquire("b", 10_000),
            (a) => a.status !== 409,
            5_000,
          ),
          200,
          "acquiring after the expiry",
        );
        lease = { name, token: second.token };
        must(second.token > first.token, "fence: the new token is not larger");
        expectError(
          await fenced(first.token, "late"),
          409,
          "lease_lost",
          "a write fenced by the old token",
        );
        const value = await agent("GET", kv(key));
        must(value.body === "a", "fence: the late write landed");
        return `token ${first.token} then ${second.token}; 409 lease_held, then 409 lease_lost for the old token`;
      },

      // Text search needs no binding (each shard's own SQLite), so a
      // local Worker can always do it: the step indexes a prefix of its
      // own and removes it again. Semantic search, which needs Workers AI
      // and Vectorize, is not tried.
      async "text search"() {
        const search = () =>
          agent("POST", "/search", {
            json: { query: `zq${run}`, prefix: notes, mode: "text" },
          });
        const before = await search();
        if (before.status === 404) {
          return "skipped: this Worker has no search route";
        }
        // 409 unless an operator already indexed a prefix above this one.
        const covered = before.status === 200;
        if (!covered) {
          expectError(
            before,
            409,
            "search_unavailable",
            "searching a prefix nobody indexed",
          );
          expectStatus(
            await admin("PUT", `/admin/search/${prefixPath(notes)}`, {
              json: { text: true },
            }),
            200,
            "indexing a prefix for search",
          );
          indexed = true;
        }
        const key = `${notes}1`;
        expectStatus(
          await agent("PUT", kv(key), {
            json: { note: `the zq${run} report is late` },
          }),
          201,
          "writing a value to find",
        );
        // The index follows the data from each shard's alarm, about a
        // second behind.
        const found = await poll(
          search,
          (a) =>
            a.status === 200 && a.body.results.some((hit) => hit.key === key),
        );
        const body = expectStatus(found, 200, "POST /search");
        const hit = body.results.find((item) => item.key === key);
        must(hit !== undefined, "search: the key written was not found");
        must(
          typeof hit.version === "number" && typeof hit.score === "number",
          "search: a result without its version and score",
        );
        must(
          hit.snippet === undefined || hit.snippet.includes("**"),
          "search: a snippet without the matched words marked",
        );
        must(
          body.index !== null && typeof body.index.lagRecords === "number",
          "search: no index progress",
        );
        return `${covered ? "already indexed" : "409 search_unavailable before the prefix was indexed"}; then found by a word of its value (version ${hit.version}${hit.snippet === undefined ? "" : ", with a snippet"})`;
      },

      async "activity recorded"() {
        const ref = await refOf(sent.idempotencyKey);
        const answer = await poll(
          () => agent("GET", "/me/activity?limit=100"),
          (a) =>
            a.status === 200 &&
            a.body.entries.some((e) => e.clientRequestId === sent.requestId) &&
            a.body.entries.some((e) => e.error === "forbidden"),
        );
        const body = expectStatus(answer, 200, "GET /me/activity");
        must(body.recorded === true, "activity: recorded is not true");
        const mine = body.entries.filter(
          (e) => e.clientRequestId === sent.requestId,
        );
        must(mine.length > 0, "activity: the PUT with x-request-id is missing");
        must(
          mine.every(
            (e) =>
              e.route === "/kv" &&
              e.method === "PUT" &&
              e.idempotencyKeyRef === ref &&
              e.auth === "client-token",
          ),
          "activity: the PUT's entry does not match it",
        );
        must(
          body.entries.some((e) => e.error === "forbidden"),
          "activity: the refused write is missing",
        );
        must(
          !JSON.stringify(body).includes(tag),
          "activity: an entry names a key",
        );
        return `${body.entries.length} entries; the PUT found by its x-request-id and Idempotency-Key ref; no keys`;
      },
    };

    for (const step of CONFORMANCE_STEPS) {
      try {
        record(step, true, await steps[step]());
      } catch (error) {
        record(
          step,
          false,
          error instanceof Mismatch
            ? error.message
            : `failed: ${error instanceof Error ? error.name : "error"}`,
        );
      }
    }
  } finally {
    // Clean up what this run made, whatever failed.
    if (changeset !== null) {
      await admin("POST", `/admin/changesets/${enc(changeset)}/reject`, {
        json: { note: "conformance check" },
      });
    }
    if (lease !== null) {
      await agent("POST", `/leases/${enc(lease.name)}/release`, {
        json: { token: lease.token },
      });
    }
    if (indexed) {
      await admin("DELETE", `/admin/search/${prefixPath(notes)}`);
    }
    await admin("DELETE", `/admin/schemas/${prefixPath(typed)}`);
    await admin("DELETE", `/admin/clients/${name}`);
  }
  return results;
}

// ---------------------------------------------------------------------------
// Playground

/**
 * A scripted multi-agent demo against the Worker at `url` (local only),
 * narrated step by step through `say(actor, text)`. Throws when the
 * Worker answers something the demo does not expect.
 * @param {{ url: string, fetch: (request: Request) => Promise<Response>,
 *   adminToken: string, say: (actor: string, text: string) => void,
 *   keep?: boolean }} options
 */
export async function runPlayground({ url, fetch, adminToken, say, keep }) {
  const origin = requireLocal(url);
  const admin = caller(origin, fetch, adminToken);
  const run = runId();
  const tag = `{pg-${run}}`;
  const planner = `pg-planner-${run}`;
  const ops = `pg-ops-${run}`;
  const queue = `${tag}:queue:jobs`;
  const config = `${tag}:config:`;
  const leaseOf = (job) => `${tag}:lease:job-${job}`;
  const outputOf = (job) => `${tag}:out:job-${job}`;
  const fence = (lease, token) => ({
    "x-stratadb-fence": `${enc(lease)}=${token}`,
  });

  say(
    "operator",
    `Creates a client for the planner agent, "${planner}": keys under ${tag}: only, no ledger. ` +
      `Its policy lets it mint tokens for sub-agents, caps it at 500 writes an hour, ` +
      `sends writes under ${config} through review (change sets), and makes a suspension instant (exactSuspension). ` +
      `The token goes to the planner; it is never printed.`,
  );
  const plannerToken = await createClient(admin, {
    name: planner,
    scope: { keys: [`${tag}:`], ledger: "none" },
    policy: {
      delegation: true,
      exactSuspension: true,
      budget: { writesPerHour: 500 },
      requireChangesets: { prefixes: [config] },
    },
  });
  const opsToken = await createClient(admin, {
    name: ops,
    scope: { keys: [`${tag}:`], ledger: "none" },
  });
  say(
    "operator",
    `Also creates "${ops}", a client of its own for repairs, so it can put keys back without borrowing an agent's token.`,
  );
  const plan = caller(origin, fetch, plannerToken);
  const repair = caller(origin, fetch, opsToken);

  try {
    const who = expectStatus(await plan("GET", "/whoami"), 200, "whoami");
    say(
      "planner",
      `Asks GET /whoami first: it is "${who.client}" (${who.auth}), may use keys under ${who.scope.keys.join(", ")}, ` +
        `and may write ${who.budget.client.write.remaining} more times this hour.`,
    );

    const mint = async (label, keys) => {
      const body = expectStatus(
        await plan("POST", "/tokens", {
          json: {
            label,
            ttlSeconds: 900,
            scope: { keys },
            budget: { writesPerHour: 100 },
          },
        }),
        201,
        `minting ${label}'s token`,
      );
      return { id: body.id, call: caller(origin, fetch, body.token) };
    };
    const a = await mint("worker-a", [
      `${tag}:queue:`,
      `${tag}:lease:`,
      `${tag}:out:`,
      config,
    ]);
    const b = await mint("worker-b", [
      `${tag}:queue:`,
      `${tag}:lease:`,
      `${tag}:out:`,
    ]);
    say(
      "planner",
      `Mints a token for each worker (POST /tokens): 15 minutes, 100 writes an hour each. ` +
        `worker-a may touch the queue, the leases, the outputs and the config; worker-b the queue, the leases and the outputs only. ` +
        `A minted token cannot mint, and acts as "${planner}".`,
    );

    for (const job of [1, 2, 3]) {
      const body = expectStatus(
        await plan("POST", `/queues/${enc(queue)}/items`, {
          json: { value: { job, task: "summarize" } },
          headers: { "idempotency-key": `pg-${run}-job-${job}` },
        }),
        201,
        `enqueueing job ${job}`,
      );
      must(typeof body.id === "number", "enqueue: no id");
    }
    say(
      "planner",
      `Enqueues three jobs, each with an Idempotency-Key, so a retry never adds one twice.`,
    );

    // One job, done properly: claim, lease, fenced write, ack, release.
    const work = async (worker, label, visibilityTimeoutMs, ttlMs) => {
      const claimed = expectStatus(
        await worker.call("POST", `/queues/${enc(queue)}/claim`, {
          json: { max: 1, visibilityTimeoutMs },
        }),
        200,
        `${label} claiming`,
      );
      const item = claimed.items[0];
      must(item !== undefined, `${label}: nothing to claim`);
      const job = item.value.job;
      const lease = expectStatus(
        await worker.call("POST", `/leases/${enc(leaseOf(job))}/acquire`, {
          json: { holder: label, ttlMs },
        }),
        200,
        `${label} acquiring the lease of job ${job}`,
      );
      return { item, job, lease };
    };
    const finish = async (worker, label, { item, job, lease }, text) => {
      expectStatus(
        await worker.call("PUT", kv(outputOf(job)), {
          body: text,
          headers: {
            ...fence(leaseOf(job), lease.token),
            "idempotency-key": `pg-${run}-${label}-out-${job}`,
            "x-request-id": `${label}-out-${job}`,
          },
        }),
        201,
        `${label} writing job ${job}'s output`,
      );
      expectStatus(
        await worker.call(
          "POST",
          `/queues/${enc(queue)}/items/${item.id}/ack`,
          { json: { claimToken: item.claimToken } },
        ),
        200,
        `${label} acking job ${job}`,
      );
      expectStatus(
        await worker.call("POST", `/leases/${enc(leaseOf(job))}/release`, {
          json: { token: lease.token },
        }),
        200,
        `${label} releasing job ${job}'s lease`,
      );
    };

    const first = await work(a, "worker-a", 30_000, 10_000);
    await finish(
      a,
      "worker-a",
      first,
      `summary of job ${first.job} by worker-a`,
    );
    say(
      "worker-a",
      `Claims job ${first.job}, takes its lease (fencing token ${first.lease.token}), writes the output with ` +
        `X-Stratadb-Fence, acks the item and releases the lease.`,
    );
    const second = await work(b, "worker-b", 30_000, 10_000);
    await finish(
      b,
      "worker-b",
      second,
      `summary of job ${second.job} by worker-b`,
    );
    say(
      "worker-b",
      `Does the same for job ${second.job} (fencing token ${second.lease.token}).`,
    );

    // A worker that stalls past its claim and its lease.
    const stalled = await work(a, "worker-a", 1_000, 1_000);
    say(
      "worker-a",
      `Claims job ${stalled.job} for 1 s, takes its lease for 1 s (token ${stalled.lease.token})... and stalls.`,
    );
    await sleep(
      Math.max(stalled.lease.expiresAt, stalled.item.claimExpiresAt) -
        Date.now() +
        200,
    );
    const takeover = await poll(
      async () => {
        try {
          return await work(b, "worker-b", 30_000, 10_000);
        } catch (error) {
          if (error instanceof Mismatch) {
            return null;
          }
          throw error;
        }
      },
      (taken) => taken !== null,
      5_000,
    );
    must(
      takeover !== null && takeover.job === stalled.job,
      "worker-b could not take over the stalled job",
    );
    await finish(
      b,
      "worker-b",
      takeover,
      `summary of job ${takeover.job} by worker-b`,
    );
    say(
      "worker-b",
      `Finds job ${takeover.job} claimable again once worker-a's claim lapsed, takes the lease with a larger token ` +
        `(${takeover.lease.token}), writes the output, acks it.`,
    );
    const late = await a.call("PUT", kv(outputOf(stalled.job)), {
      body: "a late answer",
      headers: fence(leaseOf(stalled.job), stalled.lease.token),
    });
    expectError(late, 409, "lease_lost", "worker-a's late fenced write");
    const lateAck = await a.call(
      "POST",
      `/queues/${enc(queue)}/items/${stalled.item.id}/ack`,
      { json: { claimToken: stalled.item.claimToken } },
    );
    expectError(lateAck, 409, "claim_lost", "worker-a's late ack");
    say(
      "worker-a",
      `Wakes up and writes with its old token: 409 lease_lost, nothing written. Its ack: 409 claim_lost. ` +
        `It stops: someone else has the work, and worker-b's output stands.`,
    );

    const outside = await b.call("PUT", kv(`${tag}:secret:payroll`), {
      body: "peek",
    });
    const forbidden = expectError(
      outside,
      403,
      "forbidden",
      "worker-b outside its scope",
    );
    say(
      "worker-b",
      `Tries to write ${tag}:secret:payroll, outside its token's scope: 403 forbidden (retryable: ${forbidden.retryable}). ` +
        `The hint says what to do: "${forbidden.hint}"`,
    );

    const setting = `${config}batch-size`;
    const direct = await a.call("PUT", kv(setting), { body: "50" });
    expectError(direct, 403, "changeset_required", "worker-a's direct write");
    const writes = [{ key: setting, value: "50" }];
    const rehearsal = expectStatus(
      await a.call("POST", "/changesets", {
        json: { writes },
        headers: {
          "idempotency-key": `pg-${run}-cs`,
          "x-stratadb-dry-run": "true",
        },
      }),
      200,
      "worker-a's dry run of the change set",
    );
    must(rehearsal.outcome === "would_stage", "dry run: not would_stage");
    const staged = expectStatus(
      await a.call("POST", "/changesets", {
        json: { writes },
        headers: { "idempotency-key": `pg-${run}-cs` },
      }),
      201,
      "worker-a staging the change set",
    );
    say(
      "worker-a",
      `Writing ${setting} directly answers 403 changeset_required: that prefix needs review. ` +
        `It dry-runs the change set (would_stage), then stages it: ${staged.id}, ${staged.status}, diff "${staged.diff[0].change}".`,
    );
    const listed = expectStatus(
      await admin("GET", "/admin/changesets"),
      200,
      "listing change sets",
    );
    must(
      listed.changesets.some((c) => c.id === staged.id),
      "the operator does not see the change set",
    );
    const decided = expectStatus(
      await admin("POST", `/admin/changesets/${enc(staged.id)}/approve`, {
        json: { note: "50 is fine for the demo" },
      }),
      200,
      "approving the change set",
    );
    must(decided.decided === true, "approve: not decided");
    const applied = await poll(
      () => a.call("GET", `/changesets/${enc(staged.id)}`),
      (answer) => answer.status === 200 && answer.body.status === "applied",
    );
    must(applied.body?.status === "applied", "the change set was not applied");
    say(
      "operator",
      `Sees it in GET /admin/changesets, reads the diff, and approves it with a note. ` +
        `worker-a follows GET /changesets/<id>: ${applied.body.status}, the note reads "${applied.body.note}".`,
    );

    const checkpoint = expectStatus(
      await plan("GET", `/kv-changes?prefix=${enc(`${tag}:`)}`),
      200,
      "taking a change-feed cursor",
    ).cursor;
    say(
      "planner",
      `Takes a checkpoint of the change feed (GET /kv-changes without a cursor) before the next round of work, ` +
        `so the round can be undone within five minutes.`,
    );

    const overwrite = await b.call("PUT", kv(outputOf(first.job)), {
      body: "garbage",
      headers: {
        "idempotency-key": `pg-${run}-b-overwrite`,
        "x-request-id": "worker-b-overwrite",
      },
    });
    expectStatus(overwrite, 200, "worker-b's overwrite");
    say(
      "worker-b",
      `Misbehaves: overwrites worker-a's output for job ${first.job} with garbage. It is in its scope, so it lands.`,
    );

    const suspended = expectStatus(
      await admin("POST", `/admin/clients/${planner}/suspend`, {
        json: { reason: "worker-b overwrote job output", scope: "writes" },
      }),
      200,
      "suspending the planner",
    );
    must(suspended.exact === true, "suspend: not exact");
    const refused = await b.call("PUT", kv(outputOf(second.job)), {
      body: "more garbage",
      headers: { "idempotency-key": `pg-${run}-b-again` },
    });
    expectError(refused, 403, "client_suspended", "worker-b after suspension");
    say(
      "operator",
      `Suspends "${planner}" for writes (POST /admin/clients/${planner}/suspend): exact, so from the answer on ` +
        `no write of it is admitted (drained: ${suspended.drained}). A suspension is per client: the planner and ` +
        `both workers pause. worker-b's next write answers 403 client_suspended; reads still work.`,
    );

    const activity = await poll(
      () =>
        admin(
          "GET",
          `/admin/clients/${planner}/activity?token=${b.id}&limit=20`,
        ),
      (answer) =>
        answer.status === 200 &&
        answer.body.entries.some(
          (entry) => entry.clientRequestId === "worker-b-overwrite",
        ),
    );
    const entries = expectStatus(activity, 200, "reading activity").entries;
    const last = entries.find(
      (entry) => entry.clientRequestId === "worker-b-overwrite",
    );
    must(last !== undefined, "the overwrite is not in the activity log");
    say(
      "operator",
      `Reads worker-b's activity (GET /admin/clients/${planner}/activity?token=<its id>): ${entries.length} entries; ` +
        `the overwrite is "${last.method} ${last.route} ${last.status}" with x-request-id ${last.clientRequestId}. ` +
        `Entries name routes and request ids, never keys or values.`,
    );

    const undo = (dryRun) =>
      repair("POST", "/kv-undo", {
        json: { cursors: [checkpoint], prefix: `${tag}:`, by: planner },
        headers: {
          "idempotency-key": `pg-${run}-undo`,
          ...(dryRun ? { "x-stratadb-dry-run": "true" } : {}),
        },
      });
    const planned = expectStatus(await undo(true), 200, "the undo's dry run");
    must(
      planned.keys.length === 1 &&
        planned.keys[0].key === outputOf(first.job) &&
        planned.keys[0].action === "restored",
      "the undo's plan is not the one key",
    );
    expectStatus(await undo(false), 200, "the undo");
    const restored = await repair("GET", kv(outputOf(first.job)));
    must(
      restored.body === `summary of job ${first.job} by worker-a`,
      "the undo did not restore worker-a's output",
    );
    say(
      "operator",
      `Undoes it with its own repair client: POST /kv-undo from the planner's checkpoint, by "${planner}". ` +
        `The dry run plans one key, ${planned.keys[0].key}, restored; the undo puts worker-a's output back in one commit.`,
    );

    expectStatus(
      await plan("DELETE", `/tokens/${b.id}`),
      204,
      "revoking worker-b's token",
    );
    say(
      "planner",
      `Revokes worker-b's token (DELETE /tokens/<id>): letting go stays possible while suspended. ` +
        `Revocation reaches every location within about two minutes.`,
    );

    expectStatus(
      await admin("POST", `/admin/clients/${planner}/resume`),
      200,
      "resuming the planner",
    );
    const again = await a.call("PUT", kv(`${tag}:out:report`), {
      body: "all jobs done",
      headers: { "idempotency-key": `pg-${run}-report` },
    });
    expectStatus(again, 201, "worker-a after the resume");
    say(
      "operator",
      `Resumes "${planner}" (POST /admin/clients/${planner}/resume). worker-a writes its report: 201. Done.`,
    );
  } finally {
    if (keep !== true) {
      await admin("DELETE", `/admin/clients/${planner}`);
      await admin("DELETE", `/admin/clients/${ops}`);
    }
  }
  return { run, tag, planner };
}
