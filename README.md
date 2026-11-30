# stratadb

A sharded, transactional, distributed key-value and ledger database on
Cloudflare (Workers, SQLite Durable Objects, KV, Cache API, R2).

## Status

| Step | Scope                                                            | State |
| ---- | ---------------------------------------------------------------- | ----- |
| 1-2  | Worker, one SQLite shard, key-value API                          | done  |
| 3    | Double-entry ledger, idempotency, migrations                     | done  |
| 4    | CI/CD, authentication, production environment                    | done  |
| 5    | Sharding, shard map, rebalancing                                 | done  |
| 6    | Cross-shard transactions (two-phase commit)                      | done  |
| 7    | Versions, conditional writes, transactions, MVCC                 | done  |
| 8    | Cached read path, read-your-writes, runtime config               | done  |
| 9    | Change log and snapshots in R2, restore, PITR                    | done  |
| 10   | Fault injection, invariant and linearizability checks, load test | done  |
| 11   | Tracing, metrics, rate limiting, runbook                         | done  |

Operating instructions are in [docs/runbook.md](docs/runbook.md), which
also lists what could only be verified locally and still needs to be
confirmed on the first production deploy.

## Develop

Requires Node.js 22.12 or newer (CI uses the version in `.nvmrc`).

```sh
npm ci
npm run check                    # types, formatting and the full test suite
cp .dev.vars.example .dev.vars   # local API token, ignored by git
npm run dev                      # local Worker on http://localhost:8787
```

Dependency install scripts are approved per package and version in
`package.json` (`allowScripts`). After a dependency bump, run
`npm install-scripts ls` and approve `esbuild` and `workerd` again if listed.

`npm run check` is the gate: it must pass before every commit. After changing
`wrangler.jsonc`, run `npm run types` to regenerate
`worker-configuration.d.ts` (never edit that file by hand).

## Deploying

There is one deployed environment, `production`: the Worker
`stratadb-production`, with its own Durable Object data, KV namespaces and
R2 bucket. (The top level of `wrangler.jsonc` is only for local development
and tests.)

Every push to `main` runs `.github/workflows/deploy.yml`:

1. **check**: the gate (`npm run check`).
2. **production**: waits for approval, deploys, then a read-only smoke test
   (`scripts/smoke.mjs --read-only`).

Pull requests run the gate only (`.github/workflows/ci.yml`). Pull
requests from forks always run on a GitHub-hosted runner, never on ember,
whose runners also carry the production deploy's secrets.

There is no staging environment, so nothing exercises a new version on
Cloudflare before production gets it. The gate runs the whole test suite
inside the real Workers runtime, and the approval step is the last check.

### One-time setup

In the repository's **Settings**:

| Where                              | Name                    | Value                                                 |
| ---------------------------------- | ----------------------- | ----------------------------------------------------- |
| Actions secrets                    | `CLOUDFLARE_API_TOKEN`  | token from the "Edit Cloudflare Workers" template     |
| Actions secrets                    | `CLOUDFLARE_ACCOUNT_ID` | the Cloudflare account id                             |
| Actions variables                  | `RUNNER`                | `ember` (omit to use GitHub-hosted runners)           |
| Environment `production`, secret   | `API_TOKEN`             | `openssl rand -hex 32` (for applications)             |
| Environment `production`, secret   | `ADMIN_TOKEN`           | a different `openssl rand -hex 32` (for operators)    |
| Environment `production`, variable | `WORKER_URL`            | `https://stratadb-production.<subdomain>.workers.dev` |

Add yourself as a **required reviewer** on the `production` environment to
get the approval step. The deploy uploads both tokens to the Worker, so the
GitHub environment secrets are the single source of truth: to rotate one,
change its secret and re-run the Deploy workflow. The deploy refuses to run
if either is missing or if they are the same.

### Rules

- Always deploy with `wrangler deploy` (the workflow does). The configuration
  declares Durable Object classes in `exports`, so `wrangler versions upload`
  and gradual rollouts are rejected by Cloudflare.
- A rollback cannot cross a deploy that changed the `exports` block. Treat
  such deploys as one-way and ship them on their own.
- Schema and RPC changes must work with the previous code version (expand
  first, contract in a later deploy), because a rollback runs old code
  against new data.

## API

Every error has the shape `{ "error", "reason", "requestId" }`. Every
response carries an `x-request-id` header.

Every route except `GET /health` requires a bearer token in the
`Authorization` header: `ADMIN_TOKEN` for operator routes below `/admin`,
`API_TOKEN` for everything else. Neither token opens the other's routes, so
an application never holds a credential that can rebalance, reconfigure or
restore the cluster.

### Key-value

| Request            | Success                 | Notes                               |
| ------------------ | ----------------------- | ----------------------------------- |
| `GET /kv/<key>`    | 200, the value as text  | 404 when missing; `?snapshot=n`     |
| `PUT /kv/<key>`    | 201 created, 200 update | body is the value, at most 65,536 B |
| `DELETE /kv/<key>` | 204                     | idempotent: 204 even if missing     |

Keys are at most 512 bytes of UTF-8 and may contain slashes.

Every write is applied **at most once**. A `PUT` or `DELETE` may carry an
`Idempotency-Key` header; repeating the request with the same key (after a
timeout or a 503, say) returns the stored result with
`Idempotent-Replayed: true` instead of writing again. Without the header
the Worker generates a key per request, which protects its own internal
retries; a client that retries on its own should send one.

Every value has a **version**, returned as an `ETag`. Writes can be made
conditional, and a failed condition answers 412 and changes nothing:

- `If-Match: "<version>"` writes only if the key is still at that version.
  Read, remember the ETag, write back with `If-Match`: no lost updates.
- `If-None-Match: *` creates the key but never overwrites it.

Reads can be answered with help from the Cache API without ever being
stale. Each response says how it was served in `x-stratadb-cache`:

| Value    | Meaning                                                        |
| -------- | -------------------------------------------------------------- |
| `miss`   | the value came from the shard                                  |
| `hit`    | the shard confirmed the version; the value came from the cache |
| `stale`  | served from the cache alone, because the client allowed it     |
| `bypass` | the cache was not used (snapshot read, or switched off)        |

By default every read is confirmed with the shard, so it is exactly as
fresh as an uncached read; a `GET` with `If-None-Match` answers 304 when
nothing changed. A client that prefers speed may send
`Cache-Control: max-stale=<seconds>` and is then answered from the cache
without asking the shard, at most that many seconds out of date (capped by
the operator).

**Read-your-writes.** Every read and write returns the slot snapshot it was
served at in `x-stratadb-snapshot`. Send that number back as
`x-stratadb-min-snapshot` on a stale-tolerant read and the answer is
guaranteed to include your write.

Ledger balances never use any cache: they are always read from the shard
that owns the account, and every non-key-value response is `no-store`.

### Transactions

| Request                     | Success | Body                                             |
| --------------------------- | ------- | ------------------------------------------------ |
| `POST /transactions/read`   | 200     | `{ "keys": [...], "snapshot"?: n }`              |
| `POST /transactions/commit` | 200     | `{ "reads": [{key, version}], "writes": [...] }` |

A read returns `{ snapshot, items: [{ key, value, version }] }`: a
consistent view of the keys at one point in the slot's history. Old
versions are kept for five minutes, so a `snapshot` number can be read again
during that time (410 afterwards).

A commit applies all `writes` (`{ key, value }` or `{ key, delete: true }`)
atomically, but only if every key in `reads` is still at the listed version
(`null` for a key that must still be absent); otherwise it answers 409 and
writes nothing. List everything the transaction read, not only what it
writes: that is what prevents write skew. Commits require an
`Idempotency-Key` header and are replayed like transfers.

All keys of one read or commit must share a **slot**. Put a hash tag in the
key to guarantee that: keys with the same `{tag}`, such as
`{order:42}:header` and `{order:42}:lines`, always live together (422
otherwise). At most 64 keys read and 16 written per call.

### Ledger

Amounts are integers in minor units (for example cents). "user" accounts
cannot go negative; "system" accounts can, and money enters the ledger as a
transfer from a system account. The sum of all balances, across all shards,
is therefore always zero.

| Request                             | Success                  |
| ----------------------------------- | ------------------------ |
| `PUT /ledger/accounts/<id>`         | 201 created, 200 existed |
| `GET /ledger/accounts/<id>`         | 200                      |
| `GET /ledger/accounts/<id>/entries` | 200, `?after=&limit=`    |
| `POST /ledger/transfers`            | 201, or 200 on a replay  |

`POST /ledger/transfers` requires an `Idempotency-Key` header, which becomes
the transfer id, and a JSON body `{ "fromAccount", "toAccount", "amount" }`.
Repeating a request with the same key returns the stored transfer with
`Idempotent-Replayed: true` and moves no money. Reusing a key with different
parameters is a 409. A transfer id is unique per account: the record of a
transfer lives in the two accounts' histories, so it moves with them when
data is rebalanced.

Failed transfers are not remembered: a transfer that was refused (for
example for insufficient funds) changed nothing, so the same key may be
sent again later.

A 503 on a transfer means its outcome is unknown to the caller. Retry with
the same key: the transfer is completed in the background either way, and
the retry reports what happened.

### Operations

| Request                 | Success | Notes                                          |
| ----------------------- | ------- | ---------------------------------------------- |
| `GET /admin/shard-map`  | 200     | the authoritative map and moves in progress    |
| `POST /admin/rebalance` | 202     | body `{ "shardCount": n }`, 1 to 64            |
| `GET /admin/audit`      | 200     | invariant check; `?deep=true` checks transfers |
| `GET /admin/config`     | 200     | the runtime configuration in use               |
| `PUT /admin/config`     | 200     | replace the runtime configuration              |

The runtime configuration lives in Workers KV and can be changed without a
deploy. Changes reach all locations within about a minute.

| Field              | Default | Meaning                                              |
| ------------------ | ------- | ---------------------------------------------------- |
| `cacheEnabled`     | `true`  | whether key-value reads may use the Cache API        |
| `maxStaleSeconds`  | `30`    | cap on `max-stale` a client may ask for; 0 disables  |
| `readOnly`         | `false` | maintenance mode: writes answer 503 with Retry-After |
| `rateLimitEnabled` | `true`  | whether per-client rate limiting is applied          |

## Sharding

Every key and account id hashes to one of 256 fixed **slots**. Shards own
slots, and the **shard map** (slot to shard, with a version) says who owns
what.

- The **Directory** Durable Object holds the authoritative map and is the
  only place it changes.
- A copy is published to **Workers KV**. KV is eventually consistent, so
  that copy is a routing hint only and may be minutes old.
- Every **shard** durably records the slots it owns and rejects requests for
  any other slot. The Worker then fetches the map from the Directory and
  retries, a bounded number of times.

Rebalancing moves one slot at a time: the source shard freezes the slot,
its rows are copied in pages to the target, the Directory commits a new map
version, the target starts serving, and the source deletes its copy. The
source stops serving before the target starts, so a key is never writable
on two shards. While a slot is frozen (normally well under a second),
requests for it wait briefly and otherwise answer 503 with `Retry-After`.

Each step is persisted before it is acted on and is idempotent, and the
Directory's alarm resumes unfinished moves after any crash or eviction.

## Cross-shard transfers

When both accounts live on one shard, a transfer is a single local SQLite
transaction. Otherwise a **Coordinator** Durable Object, one per transfer
id, runs two-phase commit:

1. **Prepare.** Each account's shard checks its side of the transfer and
   reserves it as a durable _hold_. Held debits count as spent and held
   credits count toward the balance cap, so a prepared leg can always be
   committed later.
2. **Decide.** The coordinator records commit (both said yes) or abort in
   its own SQLite, exactly once, before telling anyone.
3. **Finish.** Both shards turn the hold into a ledger entry, or drop it.

Every step is persisted before it is acted on and every message is
idempotent. Recovery has two independent paths:

- the coordinator's alarm repeats the outstanding step until the transfer
  is over (a decided transfer is never given up; an undecided one is
  aborted after a bounded number of attempts);
- each shard's alarm asks the coordinator about any hold that has waited
  too long, and applies the answer.

Participants are addressed by account through the stale-map-aware router,
and holds are copied along when a slot moves, so a rebalance in the middle
of a transfer does not strand it.

## Backup and restore

Every shard keeps a **change log**: SQLite triggers on each data table
append a record for every insert, update and delete, in the same
transaction as the change. Nothing can change data without being logged,
and a rolled-back transaction leaves no record. Records are numbered with a
gap-free log sequence number (LSN).

The shard's alarm copies the log to **R2** about a second after each write,
and takes a **snapshot** of all tables after every 50,000 changes. From R2
alone a shard can be rebuilt as of any point in its history: the newest
snapshot before the target is loaded and the log after it is replayed, with
a check that no LSN is missing. Snapshots are taken while writes continue;
replaying the full-row log records on top makes the result exact.

| Request                            | Purpose                                                         |
| ---------------------------------- | --------------------------------------------------------------- |
| `GET /admin/shards/<s>/backup`     | LSNs shipped and snapshotted; `?digest=true` adds a data digest |
| `POST /admin/shards/<s>/snapshot`  | take a snapshot now                                             |
| `POST /admin/shards/<new>/restore` | rebuild into a new, empty shard                                 |

`restore` takes `{ "from": "<shard>", "lsn"?: n, "time"?: ms }` and never
touches the source. It refuses a target that already holds data. The
rebuilt shard is a copy, outside the shard map: compare its digest with the
original (`.../backup?digest=true`) and decide what to do with it.

Things to know:

- Up to about one second of acknowledged writes exists only in the Durable
  Object, not yet in R2. The platform's own replication covers that window.
- Nothing in R2 is ever deleted by stratadb. Apply a lifecycle rule to the
  bucket if history should expire, and keep at least one snapshot.
- There is no route to rewind a live shard with the platform's own
  point-in-time recovery: done in place, it would break slot ownership, the
  change log in R2 and the read cache. The runbook explains why and what
  to do instead.

## Observability and limits

- **Logs.** One JSON object per line. The Worker's `request` line has the
  route name, status, duration, cache status, `requestId` and `traceId`;
  the same `requestId` is on the log lines of every Durable Object the
  request changed data in, and a transfer's id is on the coordinator's and
  both shards' lines. Paths are not logged (they contain keys).
- **Tracing.** An incoming W3C `traceparent` is continued; every response
  carries `traceparent` and `x-request-id`.
- **Metrics.** One Analytics Engine data point per request (by route, never
  by key) and per cross-shard transfer. Queries are in the runbook.
- **Rate limiting.** 600 requests per minute per client address, before
  authentication; 429 with `Retry-After` beyond that. `/health` is exempt.
- **Responses** carry `x-content-type-options: nosniff` and are `no-store`
  unless a route allows revalidated reuse.

## Verification

| What                    | Where                           | Checks                                                         |
| ----------------------- | ------------------------------- | -------------------------------------------------------------- |
| Invariant checker       | `GET /admin/audit?deep=true`    | money conserved, every transfer whole, each slot has one owner |
| Fault injection         | `test/chaos.ts`                 | dropped requests and replies, duplicates, overload, evictions  |
| Linearizability checker | `test/linearizability.ts`       | concurrent histories of one key against a register model       |
| Crash matrices          | coordinator and directory tests | every durable step of 2PC and of a slot move                   |
| Load test               | `scripts/load.mjs`              | throughput and latency, then balances, counters and the audit  |

The load test writes accounts that can never be removed, so run it only
against a deployment that holds no real data (for example production before
it goes live, or `npm run dev` locally):

```sh
LOAD_URL=https://stratadb-production.<subdomain>.workers.dev \
LOAD_API_TOKEN=<API_TOKEN> \
LOAD_ADMIN_TOKEN=<ADMIN_TOKEN> \
node scripts/load.mjs --duration=60 --concurrency=32
```

It exits non-zero if any acknowledged transfer or increment is missing or
doubled, if the cluster audit is not consistent, or if more than 1% of
requests failed.

## Layout

| File                         | Purpose                                             |
| ---------------------------- | --------------------------------------------------- |
| `src/index.ts`               | Worker entry: routing, request ids, access log      |
| `src/auth.ts`                | Bearer-token authentication                         |
| `src/http.ts`                | Responses, error-to-HTTP mapping, bounded bodies    |
| `src/routes-kv.ts`           | Key-value routes                                    |
| `src/routes-ledger.ts`       | Ledger routes                                       |
| `src/routes-transactions.ts` | Multi-key read and commit routes                    |
| `src/routes-admin.ts`        | Operator routes                                     |
| `src/read-cache.ts`          | Cached read path over the Cache API                 |
| `src/config.ts`              | Runtime configuration in Workers KV                 |
| `src/router.ts`              | Shard map cache, routing and stale-map retry        |
| `src/partition.ts`           | Key to slot hashing                                 |
| `src/shard-map.ts`           | Shard map type, validation and rebalance planning   |
| `src/directory.ts`           | Directory Durable Object: map authority, slot moves |
| `src/slots.ts`               | Per-shard slot ownership states                     |
| `src/slot-data.ts`           | Paged export, import and purge of a slot            |
| `src/changelog.ts`           | Trigger-based change log, replay, digests           |
| `src/backup.ts`              | Log shipping, snapshots and restore with R2         |
| `src/routes-backup.ts`       | Backup and restore operator routes                  |
| `src/audit.ts`               | Cluster-wide invariant checker                      |
| `src/observability.ts`       | Trace context and Analytics Engine metrics          |
| `src/rate-limit.ts`          | Per-client rate limiting                            |
| `docs/runbook.md`            | Operating instructions                              |
| `scripts/load.mjs`           | Load test with invariant verification               |
| `src/coordinator.ts`         | Coordinator Durable Object: two-phase commit        |
| `src/holds.ts`               | Participant side: prepare, commit, abort            |
| `src/retry.ts`               | The one retry policy (backoff, jitter, no overload) |
| `src/shard.ts`               | Shard Durable Object: RPC surface over SQLite       |
| `src/kv.ts`                  | Versioned key-value store: commits, snapshots, GC   |
| `src/ledger.ts`              | Double-entry ledger logic and audit                 |
| `src/migrations.ts`          | Numbered, forward-only schema migrations            |
| `src/errors.ts`              | Error codes, `Result`, `DomainError`                |
| `src/validation.ts`          | Limits and validators shared by Worker and shard    |
| `src/log.ts`                 | Structured JSON logs                                |
| `scripts/deploy.sh`          | Deploys one environment together with its secret    |
| `scripts/smoke.mjs`          | Smoke test against a deployed Worker                |
