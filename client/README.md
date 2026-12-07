# @wonbyte/stratadb-client

A typed client for [stratadb](../README.md): key-value, transactions and
the ledger, with retries that never apply a write twice.

- **One file, no dependencies.** Plain `fetch`, so it runs in Workers,
  Node 20+, Deno and Bun. Server-side only: a token in a browser is a
  token for everyone, and stratadb sends no CORS headers.
- **Safe retries.** Every write carries an idempotency key (yours, or a
  fresh one per call). After a `503`, a `429`, a dropped connection or an
  attempt that took too long, the client waits (full-jitter backoff, at least the server's `Retry-After`)
  and sends the same request again with the same key, so the write is
  applied at most once and the retry reports what happened.
- **Typed errors.** Anything else throws a `StrataError` carrying the
  status, the machine-readable `code`, the `reason` and the `requestId`,
  including a request that got no answer (status 0, code `network` or
  `timeout`).
- **Cancellable.** Every key-value and transaction call takes a `signal`.

## Install

It is published to GitHub Packages. Point the `@wonbyte` scope there in
your app's `.npmrc`, with a token that can read packages (a classic
personal access token with `read:packages`, or `GITHUB_TOKEN` in a
GitHub Actions workflow of a repository that has been given access):

```ini
@wonbyte:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NPM_TOKEN}
```

```bash
npm install @wonbyte/stratadb-client
```

Or copy `src/index.ts` into your app: it has no dependencies.

To release a new version, bump `version` in `package.json` and push to
main; the Client workflow publishes it.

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

// Keys from anywhere: 100 a request, larger lists split for you.
const { items } = await db.kv.getMany(["a", "b", "c"]);

// Give up on a slow call.
await db.kv.get("a", { signal: AbortSignal.timeout(2_000) });
```

### Transactions

```ts
// Read, compute, commit; re-run automatically on a conflict.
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
await db.ledger.transfer({
  from: "bank",
  to: "alice",
  amount: 500,
  id: "order-1001",
});
const alice = await db.ledger.account("alice"); // { balance: 500, ... }
const page = await db.ledger.entries("alice", { limit: 50 });
```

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

A `StrataError` with `outcomeUnknown` true (no answer, or a `503`
"unavailable", that outlasted the retries) means the write may or may
not have been applied: send it again with the same `idempotencyKey` to
find out. Any other error means it was not applied. `code` is typed as
`StrataErrorCode`; the full list is in
[docs/api.md](../docs/api.md#errors). `LIMITS` exports the API's limits.

## Options

| Option            | Default | Meaning                                          |
| ----------------- | ------- | ------------------------------------------------ |
| `token`           |         | the app's API token (required)                   |
| `url`             |         | the deployment's URL; or pass `binding`          |
| `binding`         |         | a service binding to the stratadb Worker         |
| `caller`          |         | your app's name in stratadb's logs and limits    |
| `retries`         | 3       | retries after a 503, a 429 or a network error    |
| `retryBaseMs`     | 100     | base of the exponential backoff                  |
| `retryMaxMs`      | 5000    | longest wait between retries                     |
| `timeoutMs`       | 10000   | how long one attempt may take; 0 for no limit    |
| `maxRetryAfterMs` | 30000   | a longer `Retry-After` is thrown, not waited out |
| `fetch`           |         | a `fetch` to use instead of the global one       |

## License

[Apache License 2.0](LICENSE).
