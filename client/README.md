# @wonbyte/stratadb-client

A typed client for [stratadb](../README.md): key-value, transactions and
the ledger, with retries that never apply a write twice.

- **One file, no dependencies.** It runs in Workers, Node 20+, Deno and
  Bun. Server-side only: a token in a browser is a token for everyone.
- **Safe retries.** Every write carries an idempotency key, so a retry
  never applies it twice ([details](#retries)).
- **Typed errors.** Anything but success throws a `StrataError` with a
  `code` to branch on, `retryable` and a `hint` ([details](#errors)).
- **Cancellable.** Every key-value, transaction and ledger call takes a
  `signal`, and every attempt has a time limit.

Jump to: [key-value](#key-value) · [transactions](#transactions) ·
[ledger](#ledger) · [errors](#errors) · [AI agents](#for-ai-agents) ·
[recipes](#recipes) · [options](#options) ·
[server compatibility](#server-compatibility)

## Install

```bash
npm install @wonbyte/stratadb-client
```

Or copy `src/index.ts` into your app: it has no dependencies.

## Use

```ts
import { Strata, StrataError } from "@wonbyte/stratadb-client";

const db = new Strata({
  url: "https://db.example.com",
  token: env.STRATADB_TOKEN,
});

// From a Worker on the same account, skip the internet:
// new Strata({ binding: env.STRATADB, token: env.STRATADB_TOKEN, caller: "shop" });
```

### Key-value

```ts
await db.kv.put("cart:42", JSON.stringify(cart));
const read = await db.kv.get("cart:42"); // { value, version, snapshot, expiresAt, cache } or null

// No lost updates: write only if nobody changed it since the read.
await db.kv.put("cart:42", next, { ifVersion: read.version });
await db.kv.put("lock:job-7", "me", { ifAbsent: true, ttlSeconds: 30 });

await db.kv.putJson("profile:42", profile);
const profile = await db.kv.getJson<Profile>("profile:42");
await db.kv.put("avatar:42", pngBytes); // not UTF-8: kept as bytes
const bytes = await db.kv.getBytes("avatar:42"); // up to 25 MiB

await db.kv.delete("cart:42");

// Every key under a hash tag, at one snapshot, page by page.
for await (const item of db.kv.listAll("{user:42}:")) console.log(item.key);

// Keys from anywhere: 100 a request, larger lists split for you (four
// requests in flight at a time), each slot's keys in one request so they
// are read at one snapshot (a slot with more than 100 keys cannot be:
// its entry in `snapshots` is then the earliest). The first request that
// fails stops the rest, and its error is thrown.
const { items } = await db.kv.getMany(["a", "b", "c"]);

// Give up on a slow call.
await db.kv.get("a", { signal: AbortSignal.timeout(2_000) });
```

### Transactions

```ts
// Read, compute, commit; re-run automatically on a conflict, after a
// short jittered wait.
await db.transactions.update(
  ["{order:9}:status", "{order:9}:total"],
  (items) => [{ key: "{order:9}:status", value: "paid" }],
);

// Or by hand, across slots if needed.
await db.transactions.commit({
  reads: [{ key: "{a}:x", version: 3 }],
  writes: [
    { key: "{a}:x", value: "1" },
    { key: "{b}:y", delete: true },
  ],
});
```

### Ledger

```ts
await db.ledger.openAccount("bank", "system");
await db.ledger.openAccount("alice");
// Pass your own id (an order id, say): a retry from anywhere then moves the money once.
// Without one the id is `<from>.<uuid>` (`from` cut to 91 characters). A token with account prefixes must
// use ids under them (`shop:order-1001` for a token limited to `shop:`).
await db.ledger.transfer({
  from: "bank",
  to: "alice",
  amount: 500,
  id: "order-1001",
});
const alice = await db.ledger.account("alice"); // { balance: 500, ... }
const page = await db.ledger.entries("alice", { limit: 50 });
```

### Retries

After a `503`, a `429`, a dropped connection (before or during the
answer's body) or an attempt that took too long, the client waits
(full-jitter backoff, at least the server's `Retry-After`) and sends the
same request again.

- Key-value writes, commits, transfers and new branches carry an
  idempotency key: yours, or a fresh one per call, made before the first
  attempt. The write is applied at most once, and the retry reports what
  happened.
- Opening an account needs no key: opening it again returns it.
- Minting a token is never retried: a second attempt would mint a second
  token.

### Errors

```ts
try {
  await db.kv.put("k", "v", { ifVersion: 3 });
} catch (error) {
  if (error instanceof StrataError && error.code === "precondition_failed") {
    // someone else wrote first: read again and retry
  }
  throw error;
}
```

A `StrataError` carries the `status`, the machine-readable `code`, the
`reason` and the `requestId`. These codes are for failures without a
normal error answer:

| `code`               | When                                                                                                  | `status`           |
| -------------------- | ----------------------------------------------------------------------------------------------------- | ------------------ |
| `network`, `timeout` | No answer, or one whose body broke off or stalled                                                     | 0, or the answer's |
| `bad_response`       | A success that is not JSON, a redirect, or an answer over `MAX_RESPONSE_BYTES`; never retried         | the answer's       |
| `invalid_request`    | The client could not build the request (a newline in a header, a lone surrogate in a key); never sent | 0                  |

A redirect is never followed: it would take the token, and a write's
body, elsewhere. No error quotes a token, key, idempotency key or URL
password, so logging one is safe: it names the input it refuses, never
its value.

A `StrataError` with `outcomeUnknown` true means the write may or may
not have been applied: send it again with the same `idempotencyKey` to
find out. That is: no answer or only part of one (`network`, `timeout`),
an answer that is not JSON, a redirect or one too large (`bad_response`), or a 5xx that outlasted the retries, unless it
is one that changes nothing (`read_only`, `key_locked`, `stale_map`,
`slot_migrating`, `misconfigured`). That includes `unavailable`, `transfer_in_progress`,
`overloaded`, `internal` and a gateway's error without a code (a 502,
504 or 524, or an HTML 500). It is also true, whatever the final
answer, when an earlier attempt of the same call ended in one of those
and a retry was then refused (`earlierOutcomeUnknown`). Otherwise every
4xx means it was not applied. `code`
is typed as `StrataErrorCode`; the full list is in
[docs/api.md](../docs/api.md#errors). `LIMITS` exports the API's limits.

`retryable` and `hint` are the server's guidance, fixed per code: whether
the same call, sent again unchanged (a write with the same
`idempotencyKey`), can succeed, and one sentence on what to do next. Both
are `null` when the server sent none (an older stratadb, or a proxy) or
no answer came. The client already retries 429s and 503s itself, and
stops early on one the server marks `retryable: false`; it never retries
more because of them.

`unsupported` (status 0, `retryable: false`) is the client's own: the
call needs a feature the server lacks (see
[Server compatibility](#server-compatibility)), and nothing was sent.

`await db.whoami()` answers what the token may do: its client name, the
kind of credential, its scope (`keys`, `ledger`, `accounts`, and
`readOnly` for a client that may only read), its client's `policy` and
`budget`, the server's `limits`, whether the deployment is in read-only
maintenance mode, and whether an operator suspended the client. An agent
can call it first instead of learning its limits from 403s.

### For AI agents

The calls behind stratadb's [agent features](../docs/agents.md), for an
agent (or the code it writes) that uses the client:

```ts
// What may I do? Plan from this instead of from 403s.
const me = await db.whoami(); // { client, auth, scope, policy, budget, limits, suspended, ... }

// Where the prefix's change feed stands now: the point to undo back to.
const { cursor } = await db.kv.changes("{notes}:");

// Check a write first: the same checks, nothing written.
const plan = await db.kv.put("{notes}:todo", "buy milk", {
  idempotencyKey: "note-1",
  dryRun: true,
}); // { dryRun: true, created: true, version, ... }
await db.kv.put("{notes}:todo", "buy milk", { idempotencyKey: "note-1" });

// Take back every change this client made under the prefix since then,
// in one commit (within five minutes; never over someone else's write).
await db.kv.undo({ cursors: [cursor], prefix: "{notes}:", by: me.client });

// After a restart: what did I already do? Routes and outcomes, never keys.
const { entries } = await db.activity({ limit: 20 });
```

Find keys by what their values say, under prefixes an operator indexed
for search (elsewhere a `StrataError` with code `search_unavailable`):

```ts
const { results, index } = await db.search("late delivery refund", {
  prefix: "{tickets}:",
  limit: 5,
}); // mode "text" by default; "semantic" or "hybrid" if the deployment has vectors
for (const hit of results) {
  // `snippet` (the words in `**`) is absent while the index has not read
  // this version yet; the index trails writes by about a second
  // (`index?.lagRecords`). Read the value itself before acting on it.
  console.log(hit.key, hit.score, hit.snippet ?? "");
  const ticket = await db.kv.get(hit.key);
}
```

Leases with fencing tokens, and work queues, for agents that share work:

```ts
const job = "{job:42}";
const lease = await db.leases.acquire(job, "worker-1", 30_000); // or lease_held
// Lands only while this token still holds the lease (else lease_lost).
await db.kv.put(`${job}:output`, "done", {
  fence: { lease: job, token: lease.token },
});
await db.leases.release(job, lease.token);

await db.queues.enqueue(
  "{jobs}:inbox",
  { job: 42 },
  { idempotencyKey: "job-42" },
);
const [item] = await db.queues.claim("{jobs}:inbox", {
  visibilityTimeoutMs: 60_000,
});
if (item !== undefined) {
  // ... do the work, idempotently: a lapsed claim is handed out again ...
  await db.queues.ack("{jobs}:inbox", item); // or claim_lost
}
```

Changes a person decides, and tokens for sub-agents:

```ts
// Stage writes for an operator's review; nothing is written yet.
const staged = await db.changesets.propose([
  { key: "{config}:batch-size", value: "50" },
]); // { id, status: "pending", diff, expiresAt, ... }
const now = await db.changesets.status(staged.id); // applied, conflicted, rejected, expired...

// Or try changes out on a private branch of a prefix first: reads see the
// branch's writes, and the live keys for everything else.
const branch = await db.branches.create("{config}:");
await db.kv.put("{config}:batch-size", "50", { branch: branch.id });
const { diff } = (await db.branches.get(branch))!; // what it would change
const proposed = await db.branches.propose(branch); // a change set, as above
// ... or: await db.branches.discard(branch);
// A live write since the branch first wrote a key refuses the proposal:
// rebase the key on it with { branch: branch.id, ifBaseVersion: <live version> }.

// A saga: steps run in order, the applied ones undone newest first if one
// fails for good. Not atomic: others see each step land.
const saga = await db.sagas.start(
  [
    { kv: { writes: [{ key: "{order:42}:state", value: "reserved" }] } },
    {
      transfer: {
        transferId: "order-42-pay",
        fromAccount: "cust-42",
        toAccount: "shop",
        amount: 1250,
      },
      compensation: { transfer: { transferId: "order-42-refund" } },
    },
  ],
  { idempotencyKey: "order-42" },
); // completed, compensated, or running (waiting)
await db.sagas.status(saga.id); // ... and sagas.list(), sagas.cancel(id)

// The JSON Schemas that apply under a prefix, with a plain summary.
const [schema] = await db.schemas("{config}:");

// A narrower, short-lived token for a sub-agent (a client with delegation).
const child = await db.mintToken({
  label: "researcher",
  ttlSeconds: 900,
  scope: { keys: ["{notes}:research:"] },
  budget: { writesPerHour: 100 },
});
const researcher = new Strata({
  url: "https://db.example.com",
  token: child.token,
});
await db.revokeToken(child.id); // when it is done
```

A transfer over the client's approval threshold answers
`status: "pending_approval"`: follow it with
`db.ledger.transferStatus(id)` and never send it again under a new id.
Errors an agent meets here are `StrataError`s with their own codes
(`lease_held`, `lease_lost`, `claim_lost`, `changeset_required`,
`branch_not_found`, `schema_violation` with `details.violations`, `budget_exceeded`,
`client_suspended`, ...), each with `retryable` and `hint`.

## Recipes

Whole, working snippets for the things apps do most.

### A Worker on the same account

A service binding reaches stratadb without leaving Cloudflare's network:
no public URL, no DNS, no TLS handshake. Bind the stratadb Worker in your
Worker's `wrangler.jsonc`:

```jsonc
{
  "services": [{ "binding": "STRATADB", "service": "stratadb" }],
}
```

Store the app's client token with `npx wrangler secret put STRATADB_TOKEN`,
then:

```ts
import { Strata } from "@wonbyte/stratadb-client";

interface Env {
  STRATADB: Fetcher;
  STRATADB_TOKEN: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const db = new Strata({
      binding: env.STRATADB,
      token: env.STRATADB_TOKEN,
      caller: "shop", // your app's name in stratadb's logs and limits
    });
    const user = new URL(request.url).searchParams.get("user") ?? "anon";
    const cart = await db.kv.getJson<string[]>(`{user:${user}}:cart`);
    return Response.json(cart?.value ?? []);
  },
};
```

### Update a value without losing anyone's change

Read, change, write back only if nobody wrote in between; on a clash, read
again and redo the change. For one key this is all it takes (for several,
use `db.transactions.update`, which does the same across keys):

```ts
import { type Strata, StrataError } from "@wonbyte/stratadb-client";

async function addToCart(db: Strata, key: string, item: string) {
  for (let attempt = 1; ; attempt++) {
    const read = await db.kv.getJson<string[]>(key);
    const cart = [...(read?.value ?? []), item];
    try {
      return await db.kv.put(
        key,
        JSON.stringify(cart),
        read === null ? { ifAbsent: true } : { ifVersion: read.version },
      );
    } catch (error) {
      const clash =
        error instanceof StrataError && error.code === "precondition_failed";
      if (!clash || attempt === 5) throw error;
    }
  }
}
```

### Page through keys yourself

`listAll` pages for you. To hand pages to a browser instead (an admin
table, an infinite scroll), keep the first page's `snapshot` and the last
page's `next`, and pass both back for the next page, so every page shows
the same moment:

```ts
import type { Strata } from "@wonbyte/stratadb-client";

async function ordersPage(db: Strata, cursor: string | null) {
  const { after, snapshot } = cursor
    ? (JSON.parse(atob(cursor)) as { after: string; snapshot: number })
    : { after: undefined, snapshot: undefined };
  const page = await db.kv.list("{shop:1}:order:", {
    limit: 50,
    ...(after === undefined ? {} : { after, snapshot }),
  });
  return {
    orders: page.items.map((item) => ({ id: item.key, value: item.value })),
    next:
      page.next === null
        ? null
        : btoa(JSON.stringify({ after: page.next, snapshot: page.snapshot })),
  };
}
```

### A write whose answer was lost

When a write times out or stratadb is briefly unavailable, the client
retries for you. If that runs out, the error's `outcomeUnknown` is true:
the write may have happened. Sending it again with the same
`idempotencyKey` (within 24 hours) is always safe: stratadb applies it
once and answers a repeat with the first write's result (`replayed: true`).
A key-value or transaction `idempotencyKey` must not start with `auto:` or
`@` (both reserved: 400 `invalid_request`):

```ts
import { type Strata, StrataError } from "@wonbyte/stratadb-client";

async function saveOrder(db: Strata, orderId: string, order: object) {
  const idempotencyKey = `save-order-${orderId}`;
  const body = JSON.stringify(order);
  try {
    return await db.kv.put(`{order:${orderId}}:body`, body, { idempotencyKey });
  } catch (error) {
    if (!(error instanceof StrataError) || !error.outcomeUnknown) throw error;
    // Later (a queue retry, the next request): same key, applied once.
    return await db.kv.put(`{order:${orderId}}:body`, body, { idempotencyKey });
  }
}
```

### Tell your own callers to come back later

An outage, a rate limit or maintenance reaches you as a `StrataError` with
status 503 or 429 and, usually, `retryAfter`. Pass that on instead of
answering 500, so browsers, queues and monitors see what happened:

```ts
import { type Strata, StrataError } from "@wonbyte/stratadb-client";

async function handle(db: Strata, key: string): Promise<Response> {
  try {
    const read = await db.kv.get(key);
    return read === null
      ? new Response("Not found", { status: 404 })
      : new Response(read.value);
  } catch (error) {
    if (
      error instanceof StrataError &&
      (error.status === 503 || error.status === 429 || error.status === 0)
    ) {
      return new Response("Try again shortly", {
        status: 503,
        headers: { "retry-after": String(error.retryAfter ?? 5) },
      });
    }
    throw error;
  }
}
```

## Options

| Option            | Default | Meaning                                                      |
| ----------------- | ------- | ------------------------------------------------------------ |
| `token`           |         | the app's API token (required)                               |
| `url`             |         | the deployment's `https:` URL; or pass `binding`             |
| `binding`         |         | a service binding to the stratadb Worker                     |
| `caller`          |         | your app's name in stratadb's logs and limits                |
| `retries`         | 3       | retries after a 503, a 429 or a network error                |
| `retryBaseMs`     | 100     | base of the exponential backoff                              |
| `retryMaxMs`      | 5000    | longest wait between retries                                 |
| `timeoutMs`       | 10000   | how long one attempt may take, body included; 0 for no limit |
| `maxRetryAfterMs` | 30000   | a longer `Retry-After` is thrown, not waited out             |
| `fetch`           |         | a `fetch` to use instead of the global one; needs `url`      |
| `traceContext`    |         | `() => { traceparent?, requestId? }`, read once per call     |

`token`, `caller` and `url` are checked when the client is made, and a
`TypeError` names the one that is wrong without quoting it: the token
must be printable ASCII without spaces, and `url` an `https:` URL with no
user name or password. Plain `http:` is refused (the token would cross
the network in the clear) except to this machine (`localhost`,
`127.0.0.1`, `[::1]`, for `npm run dev`) or with a `binding` (and no
`fetch`, which would send the requests itself), where the URL only names
the requests.

`traceContext` lets stratadb's logs be matched with your own: a W3C
`traceparent` it sends is logged by its trace id (`traceId`), and a
`requestId` as `clientRequestId`, beside stratadb's own request id. Each
is sent only when well formed (`traceparent` lower-case
`00-<32 hex>-<16 hex>-<2 hex>`, neither id all zeros; `requestId` 1 to 64
of `A-Z a-z 0-9 _ -`); anything else, or a hook that throws, is dropped
without failing the call, and neither is ever put in an error. From a
Worker whose spans Cloudflare records (an agent with
[agent tracing](../docs/agents.md#tracing-your-agent)):

```ts
import { tracing } from "cloudflare:workers";

const db = new Strata({
  binding: env.STRATADB,
  token: env.STRATADB_TOKEN,
  traceContext: () => {
    const span = tracing.getActiveSpan()?.spanContext();
    return span && { traceparent: `00-${span.traceId}-${span.spanId}-01` };
  },
});
```

An answer is read up to `MAX_RESPONSE_BYTES` (64 MiB, above the largest
stratadb sends: a 25 MiB value, or a batch read of 100 inline values
JSON-escaped); a larger one, or one whose `Content-Length` says so, is a
`bad_response` error, never retried.

`timeoutMs` runs until the whole answer has arrived, its body included: a
value read with `get` or `getBytes` too. A body that stalls is given up
and retried like a lost connection; raise `timeoutMs` (or pass 0 and a
`signal`) to read large values over a slow link.

A long poll of the change feed (`kv.changes` with `waitSeconds`) is
given `timeoutMs` plus its wait, since the server holds the answer that
long when nothing is new. `kv.watchPrefix` waits 20 seconds a request,
or two seconds under `timeoutMs`; with a wait of 0 it pauses (at least a
second, then the retry backoff) after each empty page rather than ask
again at once.

## Server compatibility

`await db.server()` answers which server this is: `{ version, features,
reported }`, from one `whoami`, kept for the client's life
(`{ refresh: true }` asks again; any `whoami()` refreshes it too).
`version` is the server's release, `null` for a server before 0.2.0,
which reports none and is taken to serve `BASELINE_FEATURES` (then
`reported` is false). No call waits for it: a call of a feature the
server is known to lack fails at once with a `StrataError` of code
`unsupported`, without being sent; and when a feature's route answers
404 or 405 and the server is not yet known, the client asks `whoami`
once, and answers `unsupported` instead if the feature is missing (a
missing key or id stays `not_found`). A dry run is never sent to a
server known to lack dry runs, which would write.

| Feature (`features`) | Client calls                                                 |
| -------------------- | ------------------------------------------------------------ |
| `activity`           | `activity`                                                   |
| `approvals`          | `ledger.transferStatus`                                      |
| `branches`           | `branches.*`, and `kv` calls with `branch`                   |
| `changes`            | `kv.changes`, `kv.watchPrefix`                               |
| `changesets`         | `changesets.propose`, `changesets.status`                    |
| `dry-run`            | `dryRun: true` on any write                                  |
| `leases`             | `leases.*`                                                   |
| `queues`             | `queues.*`                                                   |
| `sagas`              | `sagas.*`                                                    |
| `schemas`            | `schemas`                                                    |
| `search`             | `search`                                                     |
| `tokens`             | `mintToken`, `listTokens`, `revokeToken`                     |
| `undo`               | `kv.undo`                                                    |
| `mcp`, `placements`  | none: the MCP endpoint, and tenant placement (an operator's) |

Which server each client release needs. The server's own releases are in
the [changelog](../CHANGELOG.md) ("Server"); servers before 0.2.0 are
`main` at a commit, and report their version only as the MCP
`serverInfo.version` 0.1.0.

| Client     | Needs a server                                   | Uses from a newer server                                                                   |
| ---------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| Unreleased | `main` from `8e56129` (2026-12-17) on, or 0.2.0+ | nothing more                                                                               |
| 0.6.1      | `main` from `8e56129` (2026-12-17) on, or 0.2.0+ | nothing more                                                                               |
| 0.6.0      | `main` from `8e56129` (2026-12-17) on, or 0.2.0+ | `serverVersion` and `features` (0.2.0): `server()`, `unsupported`; branches, sagas (0.2.0) |
| 0.5.0      | `main` from `8e56129` (2026-12-17) on, or 0.2.0+ | nothing more                                                                               |

Each pull request runs the client's end-to-end tests against the oldest
server in the table (`scripts/compat-check.mjs`; CONTRIBUTING.md,
"Compatibility check"). Before 0.5.0, a client needs a server of its own
time; their changelog entries say what each added.

## License

[Apache License 2.0](LICENSE).
