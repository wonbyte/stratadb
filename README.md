<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/wordmark-dark.svg">
    <img alt="stratadb" src="docs/assets/wordmark-light.svg" width="360">
  </picture>
</p>

<p align="center">
  <b>One reliable database, made of many small ones, running entirely on Cloudflare.</b><br>
  Key-value storage, ACID transactions and a money-safe ledger behind a simple HTTP API.
</p>

<p align="center">
  <a href="https://github.com/wonbyte/stratadb/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/wonbyte/stratadb/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-3178c6">
  <img alt="Runtime dependencies" src="https://img.shields.io/badge/runtime%20dependencies-0-success">
  <img alt="Tests" src="https://img.shields.io/badge/tests-2%2C000%2B%20in%20workerd-brightgreen">
</p>

<p align="center">
  <a href="#documentation">Docs</a> &middot;
  <a href="#quickstart">Quickstart</a> &middot;
  <a href="#built-for-ai-agents">AI agents</a> &middot;
  <a href="#a-tour-of-the-api">Tour</a> &middot;
  <a href="docs/api.md">API reference</a> &middot;
  <a href="docs/architecture.md">How it works</a> &middot;
  <a href="docs/runbook.md">Runbook</a>
</p>

---

## What is stratadb?

stratadb is a database you talk to over HTTPS. You give it keys and
values, or accounts and transfers, and it keeps them safe, consistent and
backed up.

Under the hood it is many small SQLite databases (Cloudflare Durable
Objects), each holding a slice of your data: the _strata_. stratadb makes
them behave like **one database**. It decides where every key lives,
moves data between them while you keep working, runs transactions that
span them, and ships every change to R2 so you can restore any moment of
the last 30 days.

There is no server to run. The whole database is a TypeScript Worker with
no runtime dependencies, which you deploy to your own Cloudflare account.

**Where to start:**

- **Try it:** the [Quickstart](#quickstart) runs it on your machine, with
  no Cloudflare account.
- **Use it from code:** the [tour of the API](#a-tour-of-the-api), then the
  [TypeScript client](client/README.md).
- **Connect an AI agent:** [the essentials for agents](#the-essentials-for-agents).
- **Run it:** [deploy to your own account](docs/deploying.md#deploy-to-your-own-account),
  then the [runbook](docs/runbook.md).
- **Change it:** [AGENTS.md](AGENTS.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## What you get

| Feature                   | What it means                                                                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 🔑 **Key-value storage**  | Store text or binary values up to 25 MiB under keys you choose, optionally with an expiry time. Every value has a version, so a write can refuse to overwrite a change it didn't see. |
| 🔒 **ACID transactions**  | Read several keys at one consistent moment, then write them all or none.                                                                                                              |
| 💸 **A ledger for money** | Accounts and transfers with integer amounts. Money is never created or lost, even across shards and crashes.                                                                          |
| 🔁 **Safe retries**       | Send an `Idempotency-Key` with a write and it applies exactly once, however often you retry.                                                                                          |
| ⚡ **Fast reads**         | Reads are served from Cloudflare's edge cache whenever it holds the current version, and are never stale unless you ask.                                                              |
| 📈 **Grows with you**     | Add shards with one call. Data moves in the background while reads and writes continue.                                                                                               |
| 🛟 **Backups built in**   | Every change reaches R2 within about a second. Restore one shard, or the whole cluster, to any point in time.                                                                         |
| 🔭 **Observable**         | Structured logs, W3C tracing, per-route metrics, an invariant audit and a latency check for your alerts.                                                                              |
| 🤖 **Built for agents**   | An MCP server, scoped tokens, dry runs, branches, change sets, approvals, budgets, search, undo and a kill switch: [see below](#built-for-ai-agents).                                 |

**Good fit:** application state, user settings, carts and orders, feature
data, balances and credits: anything that needs correctness more than
complex queries, from code already running on Cloudflare.

**Not a fit:** SQL queries or secondary indexes. stratadb finds data by
key, or by key prefix within a hash tag; an opt-in
[search](docs/api.md#search) finds keys under the prefixes an operator
indexes, by their words or their meaning, but it is not a query
language. Nor is it called from browsers, only from servers and Workers:
tokens must stay secret.

## Built for AI agents

An AI agent can use stratadb directly, over MCP or HTTP, with the same
guarantees as any program, and an operator keeps the means to review,
cap, stop and undo what it does:

```text
                     operator: suspend / resume · approve · review
                            |                           |
 agent ──► scoped ──► MCP or ──► dry run ──► change set or ──► write
           token      HTTP       (nothing    approval          (Idempotency-Key,
           (whoami)              written)    (a person)         lease fence)
                                                                  │
           undo (5 min) ◄─ activity log · change feed, by client ◄┤
                                                                  │
           search (find keys by words) ◄── index ◄────────────────┤
           a consumer of your Queue    ◄── change push ◄──────────┘
```

### The essentials for agents

- **Connect** over MCP at `POST /mcp` (Streamable HTTP, JSON answers), or
  over HTTP with the routes in [`docs/openapi.json`](docs/openapi.json).
  Both take `Authorization: Bearer <token>`. In Claude Code:

  ```sh
  claude mcp add --transport http stratadb https://<your-worker>/mcp \
    --header "Authorization: Bearer <token>"
  ```

- **Call `GET /whoami` first** (MCP tool `whoami`). It says what the token
  may do, its budgets, the size limits and the features this server has.
- **Send an `Idempotency-Key` with every write.** To retry, send the same
  request with the same key; never make a new key for a retry.
- **Handle errors by their fields.** Branch on `error`, resend unchanged
  only if `retryable` is true, and otherwise do what `hint` says.
- **Check before you write** with `X-Stratadb-Dry-Run: true`: the same
  checks and the same answer, and nothing is written.
- **Don't overwrite others:** send the version you read in `If-Match`. On
  a `412`, read again before you decide.
- **Encode keys in URLs:** `{order:7}:status` is
  `/kv/%7Border:7%7D:status`. In JSON bodies, write keys as they are.

The [agent guide](docs/agents.md) has a five-minute quickstart and the
whole walkthrough, with
[what to do on every error](docs/agents.md#every-error-and-what-to-do).

### What agents and their operators can do

| To                                   | Use                                                                                                                                                                          |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connect an agent                     | The [MCP server](docs/api.md#mcp): tools, resources and prompts; [OAuth](docs/api.md#oauth-for-mcp) for hosted agents such as claude.ai                                      |
| Limit what an agent can reach        | [Scoped and read-only tokens](docs/api.md#per-client-tokens-and-scopes); an agent can [mint a narrower, short-lived one](docs/api.md#guard-rails-for-agents) for a sub-agent |
| Cap writes and spending              | [Budgets](docs/api.md#guard-rails-for-agents) per client and per minted token                                                                                                |
| Refuse malformed values              | [JSON Schemas](docs/api.md#key-schemas) per key prefix                                                                                                                       |
| Try changes in private               | [Branches](docs/api.md#branches): a copy-on-write copy of a prefix, proposed for review or thrown away                                                                       |
| Have a person decide first           | [Change sets](docs/api.md#change-sets) for writes, [approvals](docs/api.md#guard-rails-for-agents) for large transfers                                                       |
| Run several steps, undone on failure | [Sagas](docs/api.md#sagas)                                                                                                                                                   |
| Share work between agents            | [Leases](docs/api.md#leases) with fencing tokens, and [work queues](docs/api.md#work-queues)                                                                                 |
| Find keys by words or meaning        | [Search](docs/api.md#search), under the prefixes an operator indexes                                                                                                         |
| React to changes instead of polling  | [Change push](docs/api.md#change-push) to a Cloudflare Queue ([example consumer](examples/queue-consumer/README.md))                                                         |
| See what an agent did                | Its [activity log](docs/api.md#activity-log), [who wrote what](docs/api.md#who-wrote-what), and [metrics per agent](docs/runbook.md#per-agent)                               |
| Undo or stop it                      | `POST /kv-undo` for the last five minutes; [suspend the client](docs/api.md#suspending-a-client), instantly if you ask for it                                                |

To see it all working, start `npm run dev` (the [Quickstart](#quickstart)
below) and, in another terminal, run the narrated demo with several
agents ([Try it locally](docs/agents.md#try-it-locally)):

```sh
STRATADB_ADMIN_TOKEN=local-admin-token node scripts/playground.mjs
```

## Quickstart

You need Node.js 22.23 or newer.

```bash
git clone https://github.com/wonbyte/stratadb.git
cd stratadb
npm ci
npm run dev                      # stratadb is now on http://localhost:8787
```

`npm ci` runs no dependency's install script: `.npmrc` turns them off
(see [deploying](docs/deploying.md)).

In another terminal, set two variables and say hello:

```bash
export URL=http://localhost:8787 TOKEN=local-dev-token

curl -X PUT "$URL/kv/greeting" -H "Authorization: Bearer $TOKEN" -d 'Hello, strata!'
curl "$URL/kv/greeting" -H "Authorization: Bearer $TOKEN"
# Hello, strata!
```

That's a working database. Everything below runs against it.

## A tour of the API

Every request except `GET /health` needs `Authorization: Bearer <token>`.
Every error has the same shape: a code, what went wrong, whether the same
request can be retried, and what to do next.

```json
{
  "error": "not_found",
  "reason": "key does not exist",
  "requestId": "3ac4e962-c5a2-432d-a4c2-abc688c38484",
  "retryable": false,
  "hint": "Nothing exists there; check the route, or create the resource first."
}
```

### 1. Store, read and delete values

```bash
curl -i -X PUT "$URL/kv/user:42" -H "Authorization: Bearer $TOKEN" -d 'Ada'
# HTTP/1.1 201 Created
# etag: "1"            ← the value's version

curl "$URL/kv/user:42" -H "Authorization: Bearer $TOKEN"
# Ada

curl -X DELETE "$URL/kv/greeting" -H "Authorization: Bearer $TOKEN"
# (no output: 204 No Content, the key is gone)
```

Keys can be up to 512 bytes and may contain slashes, so
`users/42/profile` works too.

### 2. Update without losing someone else's change

Two people edit the same record at once: who wins? With stratadb, nobody
loses silently. Send back the version you read in `If-Match`; if the
value changed in the meantime, the write is refused with `412` and you
can re-read and try again.

```bash
curl -i -X PUT "$URL/kv/user:42" -H "Authorization: Bearer $TOKEN" \
  -H 'If-Match: "1"' -d 'Ada Lovelace'
# HTTP/1.1 200 OK, etag: "2". The same request again: 412 Precondition Failed,
# because user:42 is no longer at version 1.
```

`If-None-Match: *` does the opposite: it creates a key only if it doesn't
exist yet.

### 3. Change several keys at once

A transaction lists what it read (with the versions it saw) and what it
wants to write. Either every write happens, or none does and you get
`409`.

```bash
curl -X POST "$URL/transactions/commit" -H "Authorization: Bearer $TOKEN" \
  -H 'Idempotency-Key: order-7-paid' \
  -d '{"reads":  [{"key": "{order:7}:status", "version": null}],
       "writes": [{"key": "{order:7}:status", "value": "paid"},
                  {"key": "{order:7}:total",  "value": "4200"}]}'
```

> **Tip: keep related keys together.** The part in `{curly braces}` is a
> _hash tag_. Keys with the same tag always live on the same shard, which
> makes their transactions fast and lets you read them all at one
> consistent snapshot with `POST /transactions/read`. Transactions across
> different tags work too; they just cost a little more.

### 4. Move money

Amounts are whole numbers in the smallest unit (cents, say). Money enters
the system from a `system` account, and `user` accounts can never go
below zero.

```bash
curl -X PUT "$URL/ledger/accounts/bank"  -H "Authorization: Bearer $TOKEN" -d '{"kind":"system"}'
curl -X PUT "$URL/ledger/accounts/alice" -H "Authorization: Bearer $TOKEN" -d '{"kind":"user"}'

curl -X POST "$URL/ledger/transfers" -H "Authorization: Bearer $TOKEN" \
  -H 'Idempotency-Key: deposit-0001' \
  -d '{"fromAccount": "bank", "toAccount": "alice", "amount": 10000}'

curl "$URL/ledger/accounts/alice" -H "Authorization: Bearer $TOKEN"
# {"accountId":"alice","kind":"user","balance":10000,"version":1,"createdBy":"default"}
```

`GET /ledger/accounts/alice/entries` lists the account's history.

### 5. Retry safely

Networks fail. When a write times out or answers `503`, you can't know
whether it happened. Send the **same** `Idempotency-Key` again: if the
first attempt succeeded, you get its result back (with
`Idempotent-Replayed: true`) and nothing is applied twice. Transfers and
transactions require the header; key-value writes accept it.

### 6. Read faster when slightly old is fine

Reads are always up to date by default. If a few seconds of staleness is
acceptable, ask for it and skip the trip to the shard entirely:

```bash
curl "$URL/kv/user:42" -H "Authorization: Bearer $TOKEN" -H 'Cache-Control: max-stale=10'
# Ada Lovelace, or for up to 10 seconds after the update, the previous "Ada"
```

The `x-stratadb-cache` header tells you how a read was served (`hit`,
`miss`, `stale` or `bypass`). To always see your own writes on such
reads, send back the `x-stratadb-snapshot` you got from the write as
`x-stratadb-min-snapshot`.

### 7. List keys and read many at once

Keys that share a hash tag can be listed by prefix, in order, a page at a
time:

```bash
curl -X PUT "$URL/kv/%7Brepo:42%7D:collab:ada"  -H "Authorization: Bearer $TOKEN" -d 'admin'
curl -X PUT "$URL/kv/%7Brepo:42%7D:collab:alan" -H "Authorization: Bearer $TOKEN" -d 'read'

curl "$URL/kv?prefix=%7Brepo:42%7D:collab:&limit=50" -H "Authorization: Bearer $TOKEN"
# {"slot":161,"snapshot":2,"items":[{"key":"{repo:42}:collab:ada","version":1,"value":"admin"},
#   {"key":"{repo:42}:collab:alan","version":2,"value":"read"}],"next":null}
```

So instead of one big value holding a list, store one key per item and
list them. To fetch up to 100 keys from anywhere in one request:

```bash
curl -X POST "$URL/batch/get" -H "Authorization: Bearer $TOKEN" \
  -d '{"keys": ["user:42", "user:43", "{order:7}:status"]}'
```

### 8. Let keys expire

Give a write a time-to-live in seconds and the key disappears on its own,
which suits sessions, one-time codes and caches:

```bash
curl -X PUT "$URL/kv/session:abc" -H "Authorization: Bearer $TOKEN" \
  -H 'X-Stratadb-Ttl: 3600' -d '{"user": 42}'
```

Values above 64 KiB, up to 25 MiB, work through the same routes: stratadb
keeps them in R2 for you.

### Status codes at a glance

| Code              | Meaning                                                          | What to do                                                    |
| ----------------- | ---------------------------------------------------------------- | ------------------------------------------------------------- |
| `200` `201` `204` | It worked                                                        |                                                               |
| `400`             | The request is malformed                                         | Fix it; `reason` says what's wrong                            |
| `401`             | Missing or wrong token                                           | Check the `Authorization` header                              |
| `403`             | The token's scope doesn't cover that key or ledger action        | Use a token with the right scope                              |
| `404`             | No such key or account                                           | Check the key; create it if it should exist                   |
| `409`             | A conflict, or an idempotency key reused for a different request | Re-read and retry, or use a new key                           |
| `410`             | That snapshot is more than five minutes old                      | Read again without `snapshot`                                 |
| `412`             | Your `If-Match` / `If-None-Match` failed                         | Re-read, then decide                                          |
| `413`             | Over a size limit                                                | Send less: [the limits](docs/api.md#observability-and-limits) |
| `422`             | Valid but refused (insufficient funds, say)                      | Read `reason` and `hint`; the same request fails again        |
| `429`             | Too many requests                                                | Wait for `Retry-After`                                        |
| `503`             | Briefly unavailable; outcome unknown                             | Retry after `Retry-After`, **same idempotency key**           |

The [API reference](docs/api.md) has every route, header and limit, and
[every error code](docs/api.md#errors) with whether it is safe to retry.

## Using it from your app

stratadb is plain HTTP, so any language works. From TypeScript or
JavaScript, use the [client](client/README.md) (`@wonbyte/stratadb-client`
on npm; Node.js 20+, Workers, Deno or Bun): typed calls, no
dependencies, timeouts, cancellation, and retries that never apply a
write twice.

```ts
import { Strata } from "@wonbyte/stratadb-client";

const db = new Strata({ url: STRATADB_URL, token: STRATADB_TOKEN });
const { version } = await db.kv.putJson(`cart:${userId}`, cart);
await db.ledger.transfer({
  from: "bank",
  to: userId,
  amount: 500,
  id: orderId,
});
```

Or with plain `fetch`:

```js
const res = await fetch(`${STRATADB_URL}/kv/cart:${userId}`, {
  method: "PUT",
  headers: {
    Authorization: `Bearer ${STRATADB_TOKEN}`,
    "Idempotency-Key": crypto.randomUUID(),
  },
  body: JSON.stringify(cart),
});
if (!res.ok) throw new Error((await res.json()).reason);
const version = res.headers.get("etag");
```

From another Worker on the same account, use a **service binding** instead
of the public URL: it skips the internet entirely. Add an
`x-stratadb-caller: <your-app>` header so logs, metrics and rate limits
can tell your app apart from others.

Each app should have **its own token**, so you can revoke one without
touching the rest, limited to the keys and ledger access it needs. An
operator creates it (the token is shown once):

```bash
curl -X POST "$URL/admin/clients" -H "Authorization: Bearer $ADMIN" \
  -d '{"name":"shop","scope":{"keys":["{shop:"],"ledger":"none"}}'
```

Scopes limit what a token may touch; they don't give apps separate
namespaces. Prefix your keys and idempotency keys per app.

## Running it in production

Operator routes live under `/admin` and use a separate admin token, so an
app's token can never reconfigure the cluster.

```bash
export ADMIN=local-admin-token
curl -X POST "$URL/admin/rebalance" -H "Authorization: Bearer $ADMIN" -d '{"shardCount": 8}'   # add shards
curl "$URL/admin/shard-map"         -H "Authorization: Bearer $ADMIN"                          # watch the move
curl "$URL/admin/audit?deep=true"   -H "Authorization: Bearer $ADMIN"                          # check every invariant
```

From there you can abort a rebalance, flip read-only maintenance mode
without a deploy, take snapshots, and restore a shard or the whole
cluster to a point in time. An opt-in
[operator console](docs/runbook.md#operator-console) does the everyday
parts from a web page. The [runbook](docs/runbook.md) walks through
each of these, plus alerts and incident playbooks. To deploy your own
copy on your own Cloudflare account, follow
[Deploy to your own account](docs/deploying.md#deploy-to-your-own-account): about ten minutes,
by hand with Cloudflare's `cf` CLI. `npm run setup` checks your setup,
makes the two tokens and prints the deploy command.

## How it works, in one minute

```mermaid
flowchart LR
    app(["Your app"]) -- "HTTPS + token" --> worker["<b>Worker</b><br/>auth, routing,<br/>edge cache"]
    worker -- "by slot" --> shards[("<b>Shards</b><br/>SQLite Durable Objects<br/>your data")]
    worker -- "cross-shard work" --> coord["<b>Coordinators</b><br/>two-phase commit"]
    coord --> shards
    dir["<b>Directory</b><br/>who owns what"] -- "moves slots" --> shards
    worker -. "shard map" .-> dir
    shards -- "every change" --> r2[("R2<br/>backups")]
```

1. **Every key hashes to one of 256 slots**, and each slot belongs to
   exactly one shard. The Directory keeps that map; shards refuse slots
   they don't own, so a stale map costs a retry, never a wrong answer.
2. **Each shard is a single-threaded SQLite database**, which makes every
   operation on it naturally consistent. Every value carries a version,
   and old versions are kept for five minutes for snapshots and caching.
3. **Work that spans shards** (a transfer between two accounts, or a
   transaction across tags) goes through a coordinator running two-phase
   commit, which finishes the job even if something crashes halfway.
4. **Every change is logged by SQLite triggers** in the same transaction
   and shipped to R2, so backups can't miss anything.

The full story, with diagrams of every protocol, the guarantees, the
design trade-offs and how it is tested, is in
[How stratadb works](docs/architecture.md).

## Guarantees

- **Single keys are linearizable**: once a write is acknowledged, every
  later read sees it (unless that read opted into `max-stale`).
- **Transactions are serializable and atomic**, within a tag and across
  tags.
- **Writes apply at most once** for a given idempotency key (kept 24
  hours), and a **transfer at most once** per transfer id and account
  (treat transfer ids as one namespace and never reuse one).
- **Money is conserved**: the sum of every balance is always zero.
- **A slot is writable on at most one shard**, even while data moves.
- **Acknowledged writes are durable**, and in R2 within about a second.
- **Any moment of the last 30 days can be restored**, per shard or for
  the whole cluster at once. A restore brings back data, not in-flight
  work: see the [runbook](docs/runbook.md#backup-and-restore) for what a
  restore cannot do.

The riskiest protocols, slot moves and transfers among them, are modelled
in [`specs/`](specs), and a model checker proves the models' safety, on
top of the tests; [How it is verified](docs/architecture.md#how-it-is-verified) says
what is proved, what is searched and what is tested.

## Documentation

| Read this                                     | For                                                           |
| --------------------------------------------- | ------------------------------------------------------------- |
| [API reference](docs/api.md)                  | Every route, header, status code and limit                    |
| [AI agents](docs/agents.md)                   | A 5-minute agent quickstart, then the whole agent walkthrough |
| [OpenAPI document](docs/openapi.json)         | The data routes as OpenAPI 3.1, for tools and code generators |
| [How stratadb works](docs/architecture.md)    | Architecture, protocols, guarantees, design decisions, tests  |
| [Developing and deploying](docs/deploying.md) | Local development, CI, deploying by hand, token rotation      |
| [Runbook](docs/runbook.md)                    | Operating, monitoring, backups, restores and incidents        |
| [TypeScript client](client/README.md)         | Calling stratadb from an app, with typed calls and retries    |
| [Changelog](CHANGELOG.md)                     | What changed in each release of the server and the client     |
| [AGENTS.md](AGENTS.md)                        | Working on this repository: commands, map, invariants         |
| [Security](SECURITY.md)                       | Reporting a vulnerability, and the security model             |

## Contributing

```bash
npm run check   # types, formatting, docs build, semguard rules, spock models, then 2,000+ tests in workerd
```

`npm run check` must pass before every commit. The tests run in `workerd`
against real Durable Objects, KV, R2 and the Cache API, and include crash
matrices, fault injection, a seeded cluster simulation and a
linearizability checker. See
[CONTRIBUTING.md](CONTRIBUTING.md) for how to propose a change,
[docs/deploying.md](docs/deploying.md) for the details, and
[AGENTS.md](AGENTS.md) for the commands, the repository map and the
invariants in one page, written for coding agents and useful to anyone.

## License

stratadb and its client are licensed under the [Apache License 2.0](LICENSE).
