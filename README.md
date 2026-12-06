<h1 align="center">stratadb</h1>

<p align="center">
  <b>A sharded, transactional key-value and ledger database built entirely on Cloudflare's developer platform.</b><br>
  Workers &middot; SQLite-backed Durable Objects &middot; Workers KV &middot; Cache API &middot; R2 &middot; Analytics Engine
</p>

<p align="center">
  <a href="https://github.com/wonbyte/stratadb/actions/workflows/deploy.yml"><img alt="Deploy" src="https://github.com/wonbyte/stratadb/actions/workflows/deploy.yml/badge.svg"></a>
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-3178c6">
  <img alt="Runtime dependencies" src="https://img.shields.io/badge/runtime%20dependencies-0-success">
  <img alt="Tests" src="https://img.shields.io/badge/tests-500%2B%20in%20workerd-brightgreen">
</p>

---

stratadb turns a fleet of SQLite Durable Objects into **one logical
database** with the guarantees you would expect from a serious datastore:

- **Strongly consistent key-value storage** with versions, compare-and-set,
  multi-key ACID transactions and snapshot reads (MVCC).
- **A double-entry ledger** whose money is conserved across shards, with
  **cross-shard transfers by two-phase commit** that survive crashes at
  every step.
- **Online resharding**: 256 hash slots move between shards one at a time
  while traffic keeps flowing, and a key is never writable in two places.
- **A cached read path** that is never stale unless you ask for it, with
  read-your-writes tokens.
- **Continuous backup to R2** (a gap-free change log plus snapshots) and
  restore to any LSN or point in time.
- **Exactly-once effects**: every write and transfer carries an idempotency
  key stored in the same transaction as the effect.

Everything runs on the edge with **no servers, no containers and no runtime
dependencies**: the whole database is TypeScript on Workers, and every
test runs inside the real `workerd` runtime.

## Contents

- [Architecture at a glance](#architecture-at-a-glance)
- [Quickstart](#quickstart)
- [How it works](#how-it-works)
  - [Routing: keys, slots and the shard map](#routing-keys-slots-and-the-shard-map)
  - [Online resharding](#online-resharding)
  - [Versions, MVCC and transactions](#versions-mvcc-and-transactions)
  - [The cached read path](#the-cached-read-path)
  - [Cross-shard transfers: two-phase commit](#cross-shard-transfers-two-phase-commit)
  - [Backup, restore and point-in-time recovery](#backup-restore-and-point-in-time-recovery)
- [Guarantees](#guarantees)
- [Design decisions](#design-decisions)
- [How it is verified](#how-it-is-verified)
- [API reference](#api-reference)
- [Observability and limits](#observability-and-limits)
- [Develop](#develop)
- [Deploying](#deploying)
- [Code layout](#code-layout)
- [Roadmap](#roadmap)

## Architecture at a glance

```mermaid
flowchart TB
    client(["Client"])

    subgraph edge["Edge: every location"]
        direction LR
        cache[("Cache API<br/>immutable versions")]
        worker["<b>Worker</b><br/>auth #middot; rate limit #middot; tracing<br/>router #middot; read cache"]
        kv[("Workers KV<br/>shard map hint<br/>runtime config")]
    end

    subgraph dos["Durable Objects (SQLite)"]
        direction LR
        directory["<b>Directory</b><br/>authoritative shard map<br/>slot-move state machine"]
        shards["<b>Shard 0..N</b><br/>KV (MVCC) #middot; ledger #middot; holds<br/>slot ownership #middot; change log"]
        coord["<b>Coordinator</b><br/>pool of 64, by transfer id<br/>two-phase commit"]
    end

    subgraph store["Storage and telemetry"]
        direction LR
        r2[("R2<br/>change log + snapshots")]
        ae[("Analytics Engine<br/>per-request metrics")]
    end

    client -- "HTTPS + bearer token" --> worker
    worker <--> cache
    worker -. "hint, may be stale" .-> kv
    worker -- "map on a miss" --> directory
    worker -- "RPC by slot" --> shards
    worker -- "cross-shard transfer" --> coord
    directory -- "move slots" --> shards
    coord -- "prepare / commit / abort" --> shards
    directory -. "publish" .-> kv
    shards -- "ship log + snapshots" --> r2
    worker -. "metrics" .-> ae
```

| Component       | Platform primitive    | Role                                                                                        |
| --------------- | --------------------- | ------------------------------------------------------------------------------------------- |
| **Worker**      | Workers               | Stateless front door: authenticates, rate-limits, routes by slot, serves cached reads       |
| **Shard**       | SQLite Durable Object | Owns a set of slots; stores versioned keys, ledger accounts, 2PC holds and its change log   |
| **Directory**   | SQLite Durable Object | The single authority for the shard map; drives slot moves through a persisted state machine |
| **Coordinator** | SQLite Durable Object | One instance per cross-shard transfer id; runs and recovers two-phase commit                |
| Shard map hint  | Workers KV            | Globally replicated copy of the map, used only as a routing hint                            |
| Runtime config  | Workers KV            | Feature flags (cache, read-only, rate limit) changeable without a deploy                    |
| Read cache      | Cache API             | Per-location cache of immutable `(key, version)` values                                     |
| Backups         | R2                    | Change log segments and snapshots for restore and point-in-time recovery                    |
| Metrics         | Analytics Engine      | One data point per request and per cross-shard transfer                                     |

## Quickstart

```bash
npm ci
cp .dev.vars.example .dev.vars   # local tokens, ignored by git
npm run dev                      # http://localhost:8787
```

```bash
export URL=http://localhost:8787 TOKEN=local-dev-token
```

**Key-value with compare-and-set.** Every value has a version, returned as
an `ETag`. Write back with `If-Match` and a concurrent update can never be
lost:

```bash
curl -i -X PUT "$URL/kv/user:42" -H "Authorization: Bearer $TOKEN" -d 'Ada'
# HTTP/1.1 201 Created
# etag: "1"          (versions are per-slot commit numbers)

curl -i -X PUT "$URL/kv/user:42" -H "Authorization: Bearer $TOKEN" \
  -H 'If-Match: "1"' -d 'Ada Lovelace'
# HTTP/1.1 200 OK      (the same request again would now get 412)
```

**A multi-key ACID transaction.** Keys that share a `{hash tag}` live in the
same slot, so they can be read at one snapshot and committed atomically:

```bash
curl -s -X POST "$URL/transactions/read" -H "Authorization: Bearer $TOKEN" \
  -d '{"keys":["{order:7}:status","{order:7}:total"]}'

curl -s -X POST "$URL/transactions/commit" -H "Authorization: Bearer $TOKEN" \
  -H 'Idempotency-Key: order-7-paid' \
  -d '{"reads":[{"key":"{order:7}:status","version":null}],
       "writes":[{"key":"{order:7}:status","value":"paid"},
                 {"key":"{order:7}:total","value":"4200"}]}'
```

**Move money.** Accounts may live on different shards. The transfer is
applied exactly once, however often it is retried:

```bash
curl -s -X PUT "$URL/ledger/accounts/bank"  -H "Authorization: Bearer $TOKEN" -d '{"kind":"system"}'
curl -s -X PUT "$URL/ledger/accounts/alice" -H "Authorization: Bearer $TOKEN" -d '{"kind":"user"}'

curl -s -X POST "$URL/ledger/transfers" -H "Authorization: Bearer $TOKEN" \
  -H 'Idempotency-Key: deposit-0001' \
  -d '{"fromAccount":"bank","toAccount":"alice","amount":10000}'

curl -s "$URL/ledger/accounts/alice" -H "Authorization: Bearer $TOKEN"
# {"accountId":"alice","kind":"user","balance":10000,"version":1}
```

**Operate the cluster** with the separate admin token:

```bash
export ADMIN=local-admin-token
curl -s -X POST "$URL/admin/rebalance" -H "Authorization: Bearer $ADMIN" -d '{"shardCount":8}'
curl -s "$URL/admin/audit?deep=true"   -H "Authorization: Bearer $ADMIN"
```

## How it works

### Routing: keys, slots and the shard map

Every key and account id hashes (FNV-1a) to one of **256 fixed slots**. A
**shard map** assigns each slot to a shard and carries a version number.
Keys with the same `{tag}` hash only the tag, so they always share a slot
(the convention Redis Cluster calls hash tags). That is what lets an
application keep related keys together for transactions.

```mermaid
flowchart LR
    k1["{order:42}:header"] --> h
    k2["{order:42}:lines"] --> h
    k3["user:7"] --> h2
    h["FNV-1a(#quot;order:42#quot;)<br/>mod 256"] --> s117["slot 117"]
    h2["FNV-1a(#quot;user:7#quot;)<br/>mod 256"] --> s9["slot 9"]
    s117 --> m["shard map v12<br/>0-63 #rarr; shard-0<br/>64-127 #rarr; shard-1<br/>..."]
    s9 --> m
    m --> sh1[("shard-1")]
    m --> sh0[("shard-0")]
```

The map has one writer and many readers:

- the **Directory** Durable Object holds the authoritative copy and is the
  only place it changes;
- a copy is published to **Workers KV** as a routing hint for every
  location. KV is eventually consistent, so that copy may be old;
- every **shard** durably records which slots it owns and refuses requests
  for any other slot.

A stale hint therefore costs a retry, never a wrong answer:

```mermaid
sequenceDiagram
    autonumber
    participant W as Worker
    participant KV as Workers KV
    participant S1 as shard-1 (old owner)
    participant D as Directory
    participant S2 as shard-2 (new owner)

    W->>KV: shard map (cached hint, v11)
    W->>S1: get("user:7") for slot 9 @ v11
    S1-->>W: stale_map (slot 9 no longer owned here)
    W->>D: authoritative map (concurrent misses share one read)
    D-->>W: map v12: slot 9 to shard-2
    W->>S2: get("user:7") for slot 9 @ v12
    S2-->>W: value, version, snapshot
```

### Online resharding

`POST /admin/rebalance` plans an even spread over the new shard count, and
the Directory moves **one slot at a time** through a persisted state
machine. The source stops serving before the target starts, so a key is
never writable on two shards.

A slot is copied in two passes. The live pass copies every row while the
source **still serves the slot**, with change tracking on: triggers record
the key of every row of the slot that changes. Then the source freezes the
slot and the frozen pass sends only the rows that changed meanwhile (or a
delete for those that are gone). So the slot is unavailable only for one
round of RPCs per 1,000 changed rows, usually a single round, however large
the slot is. Requests for a frozen slot wait briefly and otherwise get
`503` with `Retry-After`. Expired idempotency records are not copied.

Every move has an id that goes with every call the Directory makes for it.
A shard refuses a call that names a different move of the same slot, so a
late or duplicated call from one move can never act on another.

`DELETE /admin/rebalance` aborts a rebalance: moves that have not committed
are undone (the target drops its copy first, then the source serves again)
and committed ones finish.

A slot is the unit of placement: all keys under one `{hash tag}` live in
one slot, on one shard, served by one single-threaded Durable Object, and
there are at most 64 shards. A tag that receives most of the traffic (one
very busy repository, say) cannot be spread further; split such data over
several tags if it outgrows one Durable Object.

```mermaid
sequenceDiagram
    autonumber
    participant D as Directory
    participant S as Source shard
    participant T as Target shard
    participant KV as Workers KV

    D->>D: persist move (slot 9: shard-1 to shard-2, move id)
    D->>T: open slot 9 (importing)
    D->>S: track changes to slot 9 (still owned, still serving)
    loop live pass, page by page
        D->>S: export page after cursor
        S-->>D: rows (kv versions, accounts, entries, holds)
        D->>T: import page
    end
    D->>S: freeze slot 9 (owned to exporting)
    loop frozen pass, page by page
        D->>S: export rows changed since tracking began
        S-->>D: current rows, or deletes
        D->>T: import page
    end
    D->>D: commit map v12 (one SQLite transaction)
    D->>T: activate slot 9 (importing to owned)
    D->>S: release slot 9 (exporting to released), purge rows
    D-)KV: publish map v12 (best effort, throttled)
```

```mermaid
stateDiagram-v2
    direction LR
    [*] --> owned: initial map
    owned --> exporting: freeze (source)
    exporting --> released: map committed, purge
    released --> importing: chosen as a target again
    [*] --> importing: chosen as target
    importing --> owned: activate (target)
```

Every step is persisted before it is acted on and is idempotent. If the
Directory crashes or is evicted mid-move, its alarm resumes the move from
the last durable step.

### Versions, MVCC and transactions

Each shard keeps **every version** of a key for five minutes, numbered by a
per-slot commit sequence. That one design gives several features:

| Feature                | How it falls out of versioned storage                                              |
| ---------------------- | ---------------------------------------------------------------------------------- |
| `ETag` / `If-Match`    | The version is the ETag; a conditional write compares it inside the transaction    |
| `If-None-Match: *`     | "Create only": the condition is "no live version"                                  |
| Snapshot reads         | `?snapshot=n` reads the newest version at or below `n`                             |
| Multi-key transactions | Optimistic: validate the read set's versions, then apply every write in one commit |
| Read-your-writes       | Responses carry the snapshot they saw; clients send it back as a minimum           |
| Immutable cache keys   | `(key, version)` never changes meaning, so it can be cached forever                |

Transactions are **optimistic and serializable**. The client lists every
key it read with the version it saw (`null` for "absent"). Within one slot
the shard re-checks them inside a single SQLite transaction and either
applies all writes or answers `409`. Listing reads, not only writes,
prevents write skew.

A commit whose keys span slots runs as a **two-phase commit**, on the same
pooled coordinators as cross-shard transfers. Each slot's shard validates
its part and locks the keys it read or writes. Once every part is
prepared, the coordinator decides, and each part applies its writes at its
slot's next sequence. While a part is prepared, a single-key write to one
of its keys waits a moment (the Worker retries it), an overlapping
multi-slot commit is refused with `409`, and the slot does not freeze for
a move. Validating under locks held until the decision keeps it
serializable with every other commit. One thing it does not give: a reader
that reads keys of two slots one after the other can see one part
committed and the other not yet, for the moment between the parts'
commits.

### The cached read path

Values are cached under **immutable `(key, version)` entries**, plus a small
pointer entry for the latest version. A normal read asks the shard only for
the current _version_ (cheap) and takes the value from the cache, so it is
exactly as fresh as an uncached read. A client that prefers latency can opt
into bounded staleness.

```mermaid
flowchart TD
    r["GET /kv/key"] --> snap{"?snapshot=n<br/>or cache off?"}
    snap -- yes --> bypass["read the shard<br/><code>x-stratadb-cache: bypass</code>"]
    snap -- no --> stale{"Cache-Control:<br/>max-stale=s?"}
    stale -- "yes, pointer fresh enough<br/>and at or above min-snapshot" --> st["serve from cache only<br/><code>stale</code>"]
    stale -- no --> ver["ask the shard for<br/>the current version"]
    ver --> hit{"(key, version)<br/>in cache?"}
    hit -- yes --> h["value from cache<br/><code>hit</code>"]
    hit -- no --> m["value from shard,<br/>cache it in the background<br/><code>miss</code>"]
```

Ledger balances never touch the cache. Cache writes run in `waitUntil`
after the response, so a cache failure can never fail a request.

### Cross-shard transfers: two-phase commit

A transfer between two accounts on the **same shard** is one local SQLite
transaction. Across shards, a **Coordinator** Durable Object runs
two-phase commit with durable **holds**. Each transfer id belongs to one of
a fixed pool of 64 coordinators, which keep one record per transfer: a
long-lived object is reached quickly, where a brand-new object per transfer
cost a global lookup about as long as the whole protocol. Every transfer
response carries a `Server-Timing` header with the path it took (`local`
or `2pc`) and, for `2pc`, the coordinator's phases.

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant W as Worker
    participant X as Coordinator (by transfer id)
    participant A as Shard of "from"
    participant B as Shard of "to"

    C->>W: POST /ledger/transfers (Idempotency-Key: t-1)
    W->>X: transfer(t-1, from, to, amount)
    X->>X: persist begin (attempt n, state preparing)
    par prepare both legs
        X->>A: prepare debit leg (hold funds)
        X->>B: prepare credit leg (hold capacity)
    end
    A-->>X: yes
    B-->>X: yes
    X->>X: persist decision: committing (compare-and-set on attempt)
    par finish both legs
        X->>A: commit leg (hold to ledger entry)
        X->>B: commit leg (hold to ledger entry)
    end
    X->>X: persist committed
    X-->>W: transfer
    W-->>C: 201 Created
```

```mermaid
stateDiagram-v2
    direction LR
    [*] --> preparing
    preparing --> committing: both legs voted yes
    preparing --> aborting: a leg voted no, or timed out
    committing --> committed: both legs applied
    aborting --> aborted: both holds dropped
    aborted --> preparing: same id retried (new attempt)
    committed --> [*]
```

What makes it safe:

- **Holds reserve the money.** Held debits count as spent and held credits
  count toward caps, so a prepared leg can always be committed later.
- **The decision is recorded exactly once**, in the coordinator's SQLite,
  before any participant hears it.
- **Attempt numbers fence stale work.** A retried transfer id gets a new
  attempt. A hold from an aborted attempt can never be committed by a later
  one, and a leg commits only if counterparty, amount and attempt all
  match.
- **Two independent recovery paths.** The coordinator's alarm repeats the
  outstanding step until the transfer is over. Each shard's alarm also asks
  the coordinator about any hold that has waited too long. A decided
  transfer is never abandoned.
- **Resharding-safe.** Participants are addressed by account through the
  stale-map-aware router, and holds move with their slot.

### Backup, restore and point-in-time recovery

Every shard keeps a **change log** written by SQLite triggers in the same
transaction as each change. Nothing can change data without being logged,
and a rolled-back transaction leaves no record. Records carry a gap-free
log sequence number (LSN).

```mermaid
flowchart LR
    subgraph shard["Shard Durable Object"]
        w["write"] --> tx["SQLite transaction"]
        tx --> data[("tables")]
        tx -- "trigger, same transaction" --> log[("changelog<br/>LSN 1, 2, 3, ...")]
    end
    log -- "alarm, ~1 s after a write" --> seg["R2: log segments<br/>shards/#lt;shard#gt;/log/"]
    data -- "first as soon as there is data, then every<br/>50,000 changes (at least an hour apart)" --> snapdir["R2: snapshots<br/>shards/#lt;shard#gt;/snapshots/#lt;lsn#gt;-#lt;uuid#gt;/"]
    seg --> restore["restore into a NEW shard<br/>newest snapshot before target<br/>+ replay log, check no LSN gaps"]
    snapdir --> restore
    restore --> digest["compare digests,<br/>then decide"]
```

Snapshots are taken while writes continue ("fuzzy"), a bounded number of
parts per alarm run with the progress saved after each, so a large shard's
snapshot simply takes several runs and survives evictions. Replaying full-row
log records on top makes the result exact. A restore can target any LSN or
wall-clock time, stops only at the end of a source transaction, and always
goes into a **new, empty shard**: it never touches the source, and the copy
is inert (it ships nothing and settles no holds). You verify it by
comparing data digests, each taken at a stated LSN, before acting on it.
A verified copy can then be promoted: it takes over every slot of the
shard it was restored from, which is fenced off first and emptied after,
and its version numbers start above the old shard's so that no version is
ever reused.

## Guarantees

| Property             | Guarantee                                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Single-key ops       | Linearizable (each slot is served by exactly one single-threaded Durable Object)                                                                             |
| Multi-key            | Serializable, atomic transactions within a slot (`{hash tag}`), validated read sets                                                                          |
| Snapshot reads       | Consistent point-in-time view of a slot for 5 minutes after the snapshot                                                                                     |
| Cached reads         | Never stale by default; bounded staleness only with `max-stale`; read-your-writes via min-snapshot                                                           |
| Writes and transfers | Applied at most once; idempotency keys stored in the same transaction as the effect                                                                          |
| Money                | Conserved: the sum of all balances across all shards is always zero                                                                                          |
| Ownership            | A slot is writable on at most one shard at any moment, including during resharding                                                                           |
| Durability           | Acknowledged writes are durable in Durable Object storage; shipped to R2 within about a second                                                               |
| Authentication       | Every route except `/health` needs a token; API and admin tokens are separate and non-overlapping; applications can each have a revocable token of their own |

## Design decisions

| Problem                                 | Decision                                                     | Why                                                                                                    |
| --------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| How to partition                        | 256 fixed slots, not consistent hashing                      | Moves are explicit and small, ownership is checkable per slot, hash tags give co-location              |
| Where the shard map lives               | Authority in a Durable Object, hint in KV                    | KV is fast everywhere but eventually consistent; shards enforce ownership, so a stale hint is harmless |
| How to avoid split brain during a move  | Source freezes and stops serving before the target activates | Briefly unavailable beats briefly inconsistent; the freeze lasts only while the changed rows are sent  |
| How to make retries safe                | Idempotency key in the same SQLite transaction as the effect | There is no window where the effect exists without its record, or the reverse                          |
| How to do cross-shard atomicity         | 2PC with durable holds and attempt fencing                   | Holds make "yes" binding; attempts stop a leftover hold from an old attempt being committed            |
| How to cache without serving stale data | Cache immutable `(key, version)`; confirm the version        | Invalidation becomes unnecessary: a cached entry is never wrong, only possibly not the newest          |
| How to capture every change for backup  | SQLite triggers write the change log                         | Application code cannot forget to log; rolled-back work leaves no trace                                |
| How to restore safely                   | Always into a new shard, verified by digest                  | An in-place rewind would break slot ownership, the R2 log and the cache                                |
| How to roll out schema changes          | Numbered, forward-only migrations; expand then contract      | A rollback runs old code on new data, so every schema must work with the previous version              |
| What to depend on                       | Nothing at runtime                                           | Smaller attack surface; the platform already provides storage, caching, queues of work and telemetry   |

## How it is verified

Correctness claims are only as good as the tests that try to break them.
The whole suite runs **inside `workerd`**, the open-source Workers runtime,
via `@cloudflare/vitest-plugin`, against real SQLite Durable Objects, KV, R2
and the Cache API.

```mermaid
flowchart LR
    gate["npm run check"] --> types["wrangler types --check<br/>tsc (strict)"]
    gate --> fmt["prettier --check"]
    gate --> tests["vitest in workerd<br/>500+ tests"]
    tests --> unit["unit: hashing, validation,<br/>retry, migrations"]
    tests --> crash["crash matrices: every durable<br/>step of 2PC and slot moves"]
    tests --> chaos["fault injection: drops,<br/>duplicates, overload, evictions"]
    tests --> lin["Wing-Gong linearizability<br/>checker on concurrent histories"]
    tests --> inv["cluster audit: money conserved,<br/>transfers whole, one owner per slot"]
```

| What                    | Where                           | Checks                                                         |
| ----------------------- | ------------------------------- | -------------------------------------------------------------- |
| Invariant checker       | `GET /admin/audit?deep=true`    | money conserved, every transfer whole, each slot has one owner |
| Fault injection         | `test/chaos.ts`                 | dropped requests and replies, duplicates, overload, evictions  |
| Linearizability checker | `test/linearizability.ts`       | concurrent histories of one key against a register model       |
| Crash matrices          | coordinator and directory tests | every durable step of 2PC and of a slot move                   |
| Load test               | `scripts/load.mjs`              | throughput and latency, then balances, counters and the audit  |

The load test writes accounts that can never be removed, so run it only
against a deployment that holds no real data: `npm run dev` locally, or a
separate test deployment. **Never against production**, which holds live
data. The "Load test" workflow does the latter for you: it deploys a
throwaway copy of the Worker with empty storage, runs the test, and deletes
the copy and its data (see the runbook). For any host other than localhost
the script refuses to start unless `LOAD_CONFIRM` is set to that host name.

```sh
LOAD_URL=http://localhost:8787 \
LOAD_API_TOKEN=<API_TOKEN> \
LOAD_ADMIN_TOKEN=<ADMIN_TOKEN> \
node scripts/load.mjs --duration=60 --concurrency=32
```

It exits non-zero if any acknowledged transfer or increment is missing or
doubled, if the cluster audit is not consistent, or if more than 1% of
requests failed.

## API reference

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

Keys are at most 512 bytes of UTF-8 and may contain slashes; `.` and `..`
are not allowed (URLs cannot address them). Values are stored byte for
byte, including a leading byte-order mark.

Every write is applied **at most once**. A `PUT` or `DELETE` may carry an
`Idempotency-Key` header; repeating the request with the same key (after a
timeout or a 503, say) returns the stored result with
`Idempotent-Replayed: true` instead of writing again. Without the header
the Worker generates a key per request, which protects its own internal
retries; a client that retries on its own should send one. Client keys are
kept for 24 hours and must not start with `auto:` (reserved for generated
keys, which are kept 5 minutes).

A `503` on a write means the outcome is unknown: the write may or may not
have been applied. Retry it **with the same `Idempotency-Key`**; a fresh key
would apply it a second time if the first attempt did succeed. A `409` is
either a conflict or `idempotency_conflict` (the key was already used for a
different request); tell them apart by the `error` field.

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

All keys of one **read** must share a **slot**. Put a hash tag in the key
to guarantee that: keys with the same `{tag}`, such as `{order:42}:header`
and `{order:42}:lines`, always live together (422 otherwise). At most 64
keys read and 16 written per call.

A **commit** may span slots. It answers `{ "snapshots": { "<slot>": n },
"versions": { "<key>": n } }`, each written key's new version, instead of
one `snapshot`. It costs a two-phase commit (about as much as a cross-shard
transfer), so keep keys that change together under one tag when you can.
It answers `503` with `Retry-After` when its outcome is unknown; retry
with the same `Idempotency-Key`.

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

| Request                                 | Success | Notes                                                     |
| --------------------------------------- | ------- | --------------------------------------------------------- |
| `GET /admin/shard-map`                  | 200     | the authoritative map and moves in progress               |
| `POST /admin/rebalance`                 | 202     | body `{ "shardCount": n }`, 1 to 64                       |
| `DELETE /admin/rebalance`               | 202     | abort the moves that have not committed                   |
| `POST /admin/cluster-restore`           | 200     | `{ "suffix", "time" }`: restore every shard, consistently |
| `POST /admin/cluster-restore/promote`   | 200     | `{ "suffix" }`: put those copies into service at once     |
| `DELETE /admin/cluster-restore?suffix=` | 200     | delete those copies                                       |
| `GET /admin/audit`                      | 200     | invariant check; `?deep=true` checks transfers            |
| `GET /admin/config`                     | 200     | the runtime configuration in use                          |
| `PUT /admin/config`                     | 200     | replace the runtime configuration                         |
| `GET /admin/clients`                    | 200     | named API clients (never their tokens)                    |
| `POST /admin/clients`                   | 201     | create a client; answers its token, once                  |
| `DELETE /admin/clients/<name>`          | 204     | revoke a client's token                                   |

The runtime configuration lives in Workers KV and can be changed without a
deploy. Changes reach all locations within about a minute.

| Field              | Default | Meaning                                              |
| ------------------ | ------- | ---------------------------------------------------- |
| `cacheEnabled`     | `true`  | whether key-value reads may use the Cache API        |
| `maxStaleSeconds`  | `30`    | cap on `max-stale` a client may ask for; 0 disables  |
| `readOnly`         | `false` | maintenance mode: writes answer 503 with Retry-After |
| `rateLimitEnabled` | `true`  | whether per-client rate limiting is applied          |

### Backup and restore

| Request                               | Purpose                                                         |
| ------------------------------------- | --------------------------------------------------------------- |
| `GET /admin/shards/<s>/backup`        | LSNs shipped and snapshotted; `?digest=true` adds a data digest |
| `POST /admin/shards/<s>/snapshot`     | take a snapshot now                                             |
| `POST /admin/shards/<new>/restore`    | rebuild into a new, empty shard                                 |
| `DELETE /admin/shards/<copy>/restore` | delete a restored copy (live shards refuse)                     |
| `POST /admin/shards/<copy>/promote`   | put a restored copy into service in place of its source         |

`restore` takes `{ "from": "<shard>", "lsn"?: n, "time"?: ms }` and never
touches the source. It refuses a target that already holds data. The
rebuilt shard is a copy, outside the shard map: compare its digest with the
original (`.../backup?digest=true`) and decide what to do with it.
`promote` hands the copy every slot of the shard it was restored from;
whatever that shard took in after the restore point is dropped (see the
runbook first).

Things to know:

- Up to about one second of acknowledged writes exists only in the Durable
  Object, not yet in R2. The platform's own replication covers that window.
- Backups keep at least 30 days of history: any point in that window can
  be restored. Older snapshots and log are deleted after each new snapshot.
  Do not add an R2 lifecycle rule as well: it cannot tell which objects a
  restore still needs.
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
  Calls over a service binding have no client address; they get 6,000 a
  minute per caller name (`x-stratadb-caller`, or "untagged"), enough for
  any normal load and low enough to cut off a caller stuck in a loop.
- **Responses** carry `x-content-type-options: nosniff` and are `no-store`
  unless a route allows revalidated reuse.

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

| Where                              | Name                    | Value                                              |
| ---------------------------------- | ----------------------- | -------------------------------------------------- |
| Environment `production`, secret   | `CLOUDFLARE_API_TOKEN`  | token from the "Edit Cloudflare Workers" template  |
| Environment `production`, secret   | `CLOUDFLARE_ACCOUNT_ID` | the Cloudflare account id                          |
| Actions variables                  | `RUNNER`                | `ember` (omit to use GitHub-hosted runners)        |
| Environment `production`, secret   | `API_TOKEN`             | `openssl rand -hex 32` (for applications)          |
| Environment `production`, secret   | `ADMIN_TOKEN`           | a different `openssl rand -hex 32` (for operators) |
| Environment `production`, variable | `WORKER_URL`            | `https://db.wonbyte.dev`                           |

Production is served on a custom domain, `db.wonbyte.dev`, because the
Cache API is a no-op on `workers.dev` addresses: the read cache would never
hit there. Creating the domain on deploy needs a token that may also edit
Workers Routes and DNS on the `wonbyte.dev` zone.

Add yourself as a **required reviewer** on the `production` environment to
get the approval step, and limit its **deployment branches** to `main`.
Keep the Cloudflare credentials as secrets of that environment, not of the
repository: repository secrets are readable by any workflow on any branch,
which could then deploy without the approval step.

The deploy uploads both tokens to the Worker, so the GitHub environment
secrets are the single source of truth. Changing one cuts off every client
that still uses the old value, so rotate without downtime:

1. `wrangler secret put API_TOKEN_NEXT --env production` with the new value;
   both are now accepted (`ADMIN_TOKEN_NEXT` for the admin token).
2. Move every client (ore's `STRATADB_TOKEN`, say) to the new value.
3. Set the new value as the `API_TOKEN` environment secret, re-run the Deploy
   workflow, then `wrangler secret delete API_TOKEN_NEXT --env production`.

The deploy refuses to run if either token is missing or if they are the
same.

### Rules

- Always deploy with `wrangler deploy` (the workflow does). The configuration
  declares Durable Object classes in `exports`, so `wrangler versions upload`
  and gradual rollouts are rejected by Cloudflare.
- A rollback cannot cross a deploy that changed the `exports` block. Treat
  such deploys as one-way and ship them on their own.
- Schema and RPC changes must work with the previous code version (expand
  first, contract in a later deploy), because a rollback runs old code
  against new data.

## Code layout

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
| `src/slot-moves.ts`          | Move ids and change tracking for live slot copies   |
| `src/changelog.ts`           | Trigger-based change log, replay, digests           |
| `src/backup.ts`              | Log shipping, snapshots and restore with R2         |
| `src/routes-backup.ts`       | Backup and restore operator routes                  |
| `src/audit.ts`               | Cluster-wide invariant checker                      |
| `src/observability.ts`       | Trace context and Analytics Engine metrics          |
| `src/clients.ts`             | Per-client data tokens: create, check, revoke       |
| `src/rate-limit.ts`          | Per-client rate limiting                            |
| `docs/runbook.md`            | Operating instructions                              |
| `scripts/load.mjs`           | Load test with invariant verification               |
| `scripts/latency-check.mjs`  | Hourly production latency and 5xx alert (Analytics) |
| `src/promotion.ts`           | Putting a restored copy into service: shard side    |
| `src/cluster-restore.ts`     | Cluster-wide consistent restore and its promotion   |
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
| `scripts/restore-drill.mjs`  | Restores every shard from R2 and compares digests   |
| `scripts/smoke.mjs`          | Smoke test against a deployed Worker                |

## Roadmap

Built in eleven steps, each ending with the full gate passing:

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
