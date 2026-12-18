# API reference

Every route stratadb serves, with its status codes, headers and limits. The [README](../README.md) has a gentler tour with examples.

The data routes are also described, for tools and code generators, by an
[OpenAPI 3.1 document](openapi.json) (the operator routes below `/admin`
are left out of it). The [agent guide](agents.md) is for pointing an AI
agent at stratadb.

## Conventions

Every error has the shape
`{ "error", "reason", "requestId", "retryable", "hint" }`. Every
response carries an `x-request-id` header.

Every route except `GET /health` requires a bearer token in the
`Authorization` header: `ADMIN_TOKEN` for operator routes below `/admin`,
`API_TOKEN` or a per-client token (below) for everything else. Neither
kind opens the other's routes, so an application never holds a credential
that can rebalance, reconfigure or restore the cluster. A missing or wrong
token answers 401; a valid token used outside its scope answers 403
`forbidden`.

stratadb is meant to be called from servers and Workers, never from a
browser: a token in a web page is a token anyone can read. It sends no
CORS headers.

Every `GET` route also answers `HEAD`, with the same status and headers
and no body. `GET /health` answers
`{ "status": "ok", "version": "<id>", "jurisdiction": null }`: the id of
the Worker version that served it, or `null` where the runtime gives none
(`npm run dev`, or a Worker without the version metadata binding), and
the jurisdiction its data is kept in (`"eu"`, `"us"`, `"fedramp"`, or
`null` for none; [deploying](deploying.md#data-residency)). It answers 503
with `"status": "misconfigured"` and a `reason` when the jurisdiction
setting is invalid, or when this Worker has found that it differs from
the one the data is in; every other route then answers 503
`misconfigured`. `GET /` answers `{ "service": "stratadb" }` to any data
token.

Errors are listed, with whether to retry, under [Errors](#errors).

### Per-client tokens and scopes

An operator can give each application its own token, created and revoked
at run time with `POST /admin/clients` and `DELETE /admin/clients/<name>`
(see [Operations](#operations)). The token looks like `sdb_<name>_<secret>`
and is shown once; stratadb stores only its hash. A revoked token stops
working within about two minutes.

A client can be limited with a **scope**:

```json
{
  "name": "shop",
  "scope": {
    "keys": ["{shop:", "shop/"],
    "ledger": "write",
    "accounts": ["shop:"]
  }
}
```

- `keys`: the key prefixes the client may read, write, list and use in
  transactions and batch reads (1 to 20 prefixes), or `null` for every
  key. A request that touches any key outside them is refused whole. A
  listing's `prefix` must start with one of them. A prefix is matched as
  written: `shop` also covers `shopify/...`, so end each one in a
  separator (`shop/`, `{shop:`).
- `ledger`: `"none"`, `"read"` (accounts and their entries), `"write"`
  (also create user accounts and transfer out of them) or `"system"`
  (also create system accounts and transfer out of them: they can go
  negative, so both mint money). Left out of a scope, it is `"none"`: a
  scope that names only key prefixes gives no ledger access.
- `accounts`: the ledger account id prefixes the client may open, read
  (the account and its entries) and transfer out of (1 to 20 prefixes),
  or `null` (the default) for every account. Each ends in a separator
  (`:` `.` `@` `_` `-`), so that `shop:` cannot also cover `shopify:`. A
  transfer's `toAccount` need not be in them: a client may pay into any
  account, but cannot read it. Such a transfer does tell the client
  whether the account exists (404 `account_not_found` otherwise). The
  client's transfer ids (its `Idempotency-Key`s on `POST
/ledger/transfers`) must start with one of them too (403 otherwise):
  transfer ids are best treated as one namespace for the deployment (see
  [Ledger](#ledger)), and this keeps one tenant from taking an id another
  will use, or learning that it was used.
- `readOnly`: `true` for a client that may only read: `GET` and `HEAD`
  routes, `POST /batch/get` and `POST /transactions/read`. Every other
  request it sends, whatever its path, is refused 403 `forbidden` before
  it is routed, so it changes nothing. `false` (the default, and what a
  client created before the flag is) leaves its other limits as they
  are. It narrows the rest of the scope, never widens it: a read-only
  client that should read the ledger still needs `ledger: "read"` or
  more. A Worker that authenticates with a Workers OIDC token is the
  client it is bound to, read-only or not. A scope cannot be changed in
  place: delete the client and create it again, which issues a new
  token. Give an AI agent, or anything that only looks, a read-only
  client: a token that leaks or is misused then writes nothing.

Without a scope a client may use every key and every account, and has
ledger `"write"`.
`API_TOKEN` has every key and ledger `"system"`. Scopes isolate what a
token may touch; they are not separate namespaces: two clients that use
the same key see the same value. Idempotency keys are separated where a
scope allows it:

- A client with `keys` has key-value and transaction idempotency keys of
  its own: stratadb stores each under the client's name
  (`@<client>:<key>`, or `@<client>.<SHA-256 of the key>` when that would
  pass 128 characters, which an `idempotency_conflict` reason may show).
  No other client can collide with it: other scoped clients' keys carry
  their own names, and an `Idempotency-Key` that starts with `@` is
  refused (400), so `API_TOKEN` and unscoped clients, whose keys are
  stored as sent, cannot name one either. Which form a client's keys
  take follows its scope: a client deleted and created again with `keys`
  added or removed stores its keys in the other form, and a retry that
  spans the change does not find its first attempt's record. A retry that spans the deploy
  that introduced this (or a rollback of it) does not find the first
  attempt's record and is applied as a new write: a plain `PUT` or
  `DELETE` writes the same thing again, and a commit with `reads` meets
  the version its first attempt wrote and answers
  `transaction_conflict`. Avoid retrying across that deploy.
- A client with `accounts` names its transfers under them (above).
- `API_TOKEN` and clients without `keys` (or without `accounts`, for
  transfers) share one namespace, as they share every key and account:
  give each application's idempotency keys a prefix of its own (`shop:`
  say) so they never collide.

### Who am I

`GET /whoami` answers what the calling token may do, and reads nothing
stored, so a program (an AI agent above all) can find out before it
tries instead of learning from 403s:

```json
{
  "client": "agent",
  "auth": "client-token",
  "scope": {
    "keys": ["agent/"],
    "ledger": "read",
    "accounts": null,
    "readOnly": true
  },
  "limits": {
    "maxKeyBytes": 512,
    "maxValueBytes": 65536,
    "maxLargeValueBytes": 26214400,
    "maxTtlSeconds": 315360000,
    "maxBatchKeys": 100,
    "maxReadKeys": 64,
    "maxCommitReads": 64,
    "maxCommitWrites": 16,
    "maxListLimit": 1000,
    "maxChangesLimit": 1000,
    "maxIdBytes": 128,
    "maxTransferMinor": 1000000000000,
    "maxEntryPageSize": 200
  },
  "readOnly": false
}
```

- `client`: the client's name, or `"default"` for `API_TOKEN`.
- `auth`: `"api-token"` (`API_TOKEN` or `API_TOKEN_NEXT`),
  `"client-token"` (`sdb_...`) or `"oidc"` (a Workers OIDC token, below).
- `scope`: as in [Per-client tokens and scopes](#per-client-tokens-and-scopes),
  every field filled in: `null` means every key or every account.
  `API_TOKEN` has every key and account, ledger `"system"`, and may write.
- `limits`: the sizes and counts requests are checked against: the
  longest key; the largest value kept inline (and a transaction value's
  largest), and the largest a `PUT /kv/<key>` takes; the longest
  time-to-live; the most keys of a batch read, a transaction read, and a
  commit's reads and writes; the largest `limit` of a listing and of a
  change feed page; the longest account id, transfer id or
  `Idempotency-Key`; the largest transfer, in minor units; and the
  largest page of ledger entries.
- `readOnly`: `true` while the deployment is in maintenance mode, when
  every write answers 503 `read_only` (to every token).

It is a data route like the others: authenticated (any data token; the
admin token answers 401, as on every data route) and rate limited, and it
answers no token, hash or secret. It answers `HEAD` too.

**For agents.** Start with `GET /whoami`; send writes with an
`Idempotency-Key`; on an error, act on `retryable` and `hint`
([Errors](#errors)): retry only a `retryable` one, after `Retry-After`,
with the same `Idempotency-Key`. Each client has its own rate limit
budget, keyed by its name (`client:<name>`), so one busy agent does not
use up another client's: give each agent its own client rather than
sharing `API_TOKEN` ("default", one budget). A Worker's OIDC token
counts against the client it is bound to. The limit itself is the same
for every client (see [Observability and limits](#observability-and-limits)):
the Workers Rate Limiting binding fixes it at deploy time, so no
per-client override exists.

### Workers OIDC tokens (prototype)

A Worker can prove which client it is with a token from an
[`oidc_tokens` binding](https://blog.cloudflare.com/oidc-workers-bindings)
instead of holding a client token: it sends `await env.<BINDING>.getToken()`
as its bearer token, fresh for each request or until shortly before the
token's `exp`. stratadb accepts it on the data routes (never `/admin`) as
the client an operator bound the Worker's subject to, with that client's
scope. It is accepted only when:

- it is an ES256 JWT signed by a key the operator pinned
  (`PUT /admin/oidc`; stratadb never fetches keys);
- `iss` is `https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>` exactly
  (not the `/federated` issuer), and `aud` is or includes the pinned
  audience;
- `iat` and `exp` are present, it has not expired and is not from the
  future (60 seconds of clock skew either way), `nbf` if present has
  passed, and it lives at most an hour;
- `sub` is a bound `worker:<WORKER_ID>` exactly: a Preview's
  (`...:preview:<id>`) or local development's (`...:dev`) token never
  matches;
- the bound client exists and is the one bound: `PUT /admin/oidc` refuses
  a binding to a client that does not exist, and records the client's
  `createdAt` in it. Deleting the client revokes its Worker for good: a
  client created again under the same name is not bound until the
  binding is saved again without `createdAt`. A binding sent back with
  the `createdAt` that `GET /admin/oidc` gave must still match the
  client.

Anything else is `401 unauthorized`, as for a wrong token. Tokens signed by
a key that is not pinned are logged, at most once a minute per isolate
(`an OIDC token is signed by a key that is not pinned`): Cloudflare has
rotated its keys, and the operator pins the new one (see the
[runbook](runbook.md#workers-oidc-tokens)).

### Key-value

| Request                      | Success                 | Notes                                     |
| ---------------------------- | ----------------------- | ----------------------------------------- |
| `GET /kv/<key>`              | 200, the value as text  | 404 when missing; `?snapshot=n`           |
| `PUT /kv/<key>`              | 201 created, 200 update | body is the value, at most 25 MiB         |
| `DELETE /kv/<key>`           | 204                     | idempotent: 204 even if missing           |
| `GET /kv?prefix=<p>`         | 200, a page of keys     | `after`, `limit`, `snapshot`, `values`    |
| `GET /kv-changes?prefix=<p>` | 200, a page of changes  | `cursor`, `limit`, `wait`                 |
| `POST /batch/get`            | 200                     | `{ "keys": [...] }`, up to 100, any slots |

A `PUT` answers `{ "key", "outcome": "created" | "updated", "version" }`
with the version also in `ETag` and the slot snapshot in
`x-stratadb-snapshot`.

Keys are at most 512 bytes of UTF-8 and may contain slashes, but no
segment between slashes may be `.` or `..` (URL normalization would fold
it into another key's path), and a key must be well-formed Unicode: one
with a lone UTF-16 surrogate (half of a pair, which has no UTF-8) sent in
a JSON body answers 400 `invalid_request`, since no path could name it.
Encode the key as one URL path segment
(`encodeURIComponent`, slashes included); the client does. Values are
stored byte for byte, including a leading byte-order mark. A value that
is valid UTF-8 is text, served as `text/plain; charset=utf-8`; any other
bytes are kept as a binary value in R2 (as large values are, whatever
its size) and served as `application/octet-stream`. Transactions take
text values only, and like keys they must be well-formed Unicode: a
value with a lone surrogate (`"\ud800"` in the JSON) answers 400
`invalid_request`, since it has no UTF-8 to store. So does such a
listing `prefix` (`/admin/restore-keys`).

**Large values.** A value above 65,536 bytes (up to 25 MiB) is stored in
R2 and read back through the same routes, with the same versions,
conditions and idempotency. Such reads always come from R2, never the
edge cache, and listings and batch reads show them as
`{ "large": true, "size": n }` without the bytes.

**Expiring keys.** Send `X-Stratadb-Ttl: <seconds>` with a `PUT` (1 second
to 10 years), or `"ttl": <seconds>` on a transaction write. Once the time
passes the key reads as absent everywhere, and `If-None-Match: *` can
create it again; the space is reclaimed within minutes. A read of a key
that expires carries `X-Stratadb-Expires-At` (milliseconds since the
epoch), and listings include `expiresAt`. A later write without a TTL
makes the key permanent again. A stale-tolerant cached read
(`max-stale`) is answered as of when it was cached, so it can show an
expired key for up to that many seconds.

**Listing keys.** `GET /kv?prefix=<p>` lists the live keys that start with
`p`, in key order. The prefix must contain a whole hash tag (`{user:42}:`,
not `user:`), so that every matching key lives in one slot and the listing
is one cheap, consistent range read. It answers
`{ "slot", "snapshot", "items": [{ key, value, version }], "next" }`, at
most `limit` items (default 100, at most 1,000; a page also ends after
about 1 MiB of values, or after looking at 10,000 keys, deleted and
expired ones included). When `next` is not null, ask again with
`after=<next>&snapshot=<snapshot>` for the following page: every page
then shows the same moment (for five minutes). A page can hold fewer
items than `limit`, or none, and still have a `next`: keep going until
`next` is null. `next` is not always the last item's key. `values=false` lists keys
and versions only. A `prefix` longer than a key may be, or an `after`
that is not a valid key, answers 400.

**Change feed.** `GET /kv-changes?prefix=<p>` follows every change
committed under `p`: puts, deletes, and the writes of transactions,
single- and multi-slot. As for a listing, the prefix must contain a whole
hash tag, so that its keys share one slot and the feed is that slot's
history. Without `cursor` it answers the cursor of now and no changes:
take it, read the data you need (`GET /kv?prefix=...`, with the snapshot
the listing answers if you page), and follow the feed from there. With
`cursor=<c>` it answers

```json
{
  "slot": 42,
  "changes": [
    { "key": "{user:42}:a", "version": 17, "value": "1" },
    { "key": "{user:42}:b", "version": 18, "deleted": true },
    { "key": "{user:42}:c", "version": 19, "large": true, "size": 70000 },
    {
      "key": "{user:42}:d",
      "version": 19,
      "value": "x",
      "expiresAt": 1797000000000
    }
  ],
  "cursor": "1.16.j",
  "more": false
}
```

in commit order: by version (the slot's commit sequence, the key's new
version, shared by every key of one commit), then key. Send `cursor` back
to go on after them. A page holds at most `limit` changes (default 100,
at most 1,000) or about 1 MiB of keys and values, but never splits a
commit, so its last commit can take it past either; it also stops after
looking at 10,000 versions of the slot (other prefixes' included), even
empty. `more: true` means ask again at once. The cursor only ever moves
past changes the page returned, or past commits with nothing under `p`.
It is opaque, valid for this prefix's slot only (another slot's answers
400), and stays valid across slot moves: the slot's history and sequence
move with it. A large value is marked `large` with its `size`, as in
listings: read it with `GET /kv/<key>?snapshot=<version>`, within five
minutes, or the latest. `wait=<seconds>` (0 to 25, default 0) makes the
request a long poll: when nothing is new it waits for a commit in the
slot, up to that long, then answers (with the same cursor, or one moved
past other prefixes' commits).

What the feed does not show: a key's expiry by its time-to-live is not a
change (the put shows `expiresAt`; the key then reads as absent), and a
delete of a key that does not exist changes nothing. A prepared
multi-slot transaction shows nothing until its part in this slot commits;
each slot's part then appears in that slot's feed.

History is kept for five minutes after it is superseded (as snapshots
are). A cursor older than what is kept answers `410 cursor_expired`, and
so does one ahead of the slot's history (after an operator promoted a
restored copy, every older cursor is refused: the slot's history was
rewound). Never a silent gap: read the data again and start from a new
cursor. The TypeScript client's `kv.watchPrefix(prefix, { cursor })`
follows a feed as an async iterator, long-polling, retrying network
errors and 503s with the same cursor, and throws a `StrataError` with
code `cursor_expired`.

**Batch reads.** `POST /batch/get` with `{ "keys": [...] }` reads up to 100
keys in one request, from any slots, asking each shard once, in parallel.
It answers `{ "items": [...], "snapshots": { "<slot>": n } }`, items in
request order (a missing key has `value` and `version` null). Keys of one
slot are read at one snapshot; the batch as a whole is not one snapshot
across slots. Its body may be up to 307,757 bytes (413
`payload_too_large` beyond): enough for 100 keys of the longest length
even when JSON escapes every byte (a control character takes six). The
client's `getMany` splits by both the key count and a body size of
128 KiB, the limit of servers released before this one (and refuses,
without sending it, a key no batch body could carry).

**Reads wait for transactions in flight.** While a multi-slot transaction
is applying its writes, reads of the keys it writes (and listings that
cover them) wait a moment, up to a few seconds, and answer `503` with
`Retry-After` beyond that. So once a reader has seen any part of a
transaction, it sees all of it. Reads at an explicit `snapshot` never
wait.

Every write is applied **at most once**. A `PUT` or `DELETE` may carry an
`Idempotency-Key` header; repeating the request with the same key (after a
timeout or a 503, say) returns the stored result instead of writing again,
a `PUT`'s with `Idempotent-Replayed: true` (a `DELETE` answers 204 either
way, without it). Without the header
the Worker generates a key per request, which protects its own internal
retries; a client that retries on its own should send one. Client keys are
kept for 24 hours and must not start with `auto:` (reserved for generated
keys, which are kept 5 minutes) or `@` (reserved for the keys stored for
clients with key prefixes, below): either answers 400 `invalid_request`.
The same holds for a transaction's `Idempotency-Key`.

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

`If-Match: *` and lists of versions are refused (400): send exactly one
version. Sending both headers is refused too.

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
nothing changed. `If-None-Match` is compared as RFC 9110 says: a weak
validator (`W/"7"`) matches like a strong one, a list matches if any of
its tags does, and `*` matches any key that exists. A client that prefers speed may send
`Cache-Control: max-stale=<seconds>` and is then answered from the cache
without asking the shard, at most that many seconds out of date (capped by
the operator).

A confirmed read checks the cached value against a SHA-256 digest the
shard sends, and treats a mismatch as a miss. A `max-stale` read trusts
the cache without asking the shard, which assumes no other Worker on the
zone writes into its Cache API ([Deploying](deploying.md)).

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

Transaction values are text only, at most 65,536 bytes each (store larger
or binary values with `PUT /kv/<key>`), with expiry as `"ttl": <seconds>`
on a write. A commit's body may be up to 8 MiB, a read's up to 197,057
bytes (64 keys of the longest length even when JSON escapes every byte).

A commit that touches one slot answers `{ "snapshot", "snapshots":
{ "<slot>": n }, "versions": { "<key>": n } }`; a multi-slot commit the
same without `snapshot`. A multi-slot commit that took more than a day to
reach one of its shards may answer `null` for the versions of a slot whose
part was applied long before (its record of the sequence is gone).

All keys of one **read** must share a **slot**. Put a hash tag in the key
to guarantee that: keys with the same `{tag}`, such as `{order:42}:header`
and `{order:42}:lines`, always live together (422 otherwise). At most 64
keys read and 16 written per call.

A **commit** may span slots. It costs a two-phase commit (about as much as a cross-shard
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

`PUT /ledger/accounts/<id>` takes an optional body `{ "kind": "user" }`
(the default) or `{ "kind": "system" }`, and answers the account,
`{ "accountId", "kind", "balance", "version" }` (`GET` answers the same);
opening an account that exists with another kind is a 409
`account_conflict`. `.../entries` answers
`{ "entries": [{ "version", "transferId", "counterparty", "amount", "balanceAfter" }], "nextAfter" }`:
the account's history oldest first, `amount` signed (negative for a
debit), `limit` 1 to 200 (default 50); send `nextAfter` back as `after`
for the next page, until it is null. A transfer answers
`{ "transferId", "fromAccount", "toAccount", "amount" }`.

Account ids, transfer ids and every `Idempotency-Key` are 1 to 128
characters of `A-Z a-z 0-9 _ . : @ -`, and not `.` or `..`. Amounts are
whole numbers of minor units from 1 to 10^12.

`POST /ledger/transfers` requires an `Idempotency-Key` header, which becomes
the transfer id, and a JSON body `{ "fromAccount", "toAccount", "amount" }`.
A client with account prefixes uses transfer ids under one of them
(`shop:order-42`).
Repeating a request with the same key returns the stored transfer with
`Idempotent-Replayed: true` and moves no money. Reusing a key with different
parameters is a 409. The record of a transfer lives in the two accounts'
histories (so it moves with them when data is rebalanced), and a transfer
id is remembered per account: reusing one for a transfer that touches
either account is a replay or a 409. Reusing it for two other accounts is
not reliably caught: it may be refused (409, while the coordinator that
ran the first, for 24 hours after it, remembers it) or applied as a new
transfer (when the two accounts share a shard). So treat transfer ids as
one namespace for the whole deployment and never reuse one; a client with
account prefixes is held to ids under them for that reason (above).

Failed transfers are not remembered: a transfer that was refused (for
example for insufficient funds) changed nothing, so the same key may be
sent again later.

A 503 on a transfer means its outcome is unknown to the caller. Retry with
the same key: the transfer is completed in the background either way, and
the retry reports what happened.

### MCP

`POST /mcp` is a [Model Context Protocol](https://modelcontextprotocol.io)
server, so an AI agent can use stratadb directly. It speaks MCP's
Streamable HTTP transport with JSON responses only (no SSE stream: `GET
/mcp` answers 405), protocol version `2025-11-25` (and `2025-06-18`, when
the client asks for it), and keeps no session: every request carries its
token. One JSON-RPC message per request; batches are refused.
It serves tools, [resources and prompts](#mcp-resources-and-prompts).

Connect with the same bearer token an application would use: `API_TOKEN`,
or better a per-client token whose [scope](#per-client-tokens-and-scopes)
holds only what the agent needs. The admin token is refused (401), and no
tool reaches an `/admin` route. In an MCP client's configuration:

```json
{
  "mcpServers": {
    "stratadb": {
      "type": "http",
      "url": "https://<your-worker>/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

or, for Claude Code,
`claude mcp add --transport http stratadb https://<your-worker>/mcp --header "Authorization: Bearer <token>"`.

Each tool call is turned into a request for the route below and answered
by it in the Worker itself, with the caller's token and scope: the same
validation, scope checks and read-only mode (a write tool answers
`read_only` while it is on; read tools keep working). A call counts once
against the [rate limit](#observability-and-limits). Requests that carry
an `Origin` other than the Worker's own are refused (403), against DNS
rebinding.

| Tool                    | Route                               | Read-only | Destructive | Idempotent |
| ----------------------- | ----------------------------------- | --------- | ----------- | ---------- |
| `kv_get`                | `GET /kv/<key>`                     | yes       | no          | yes        |
| `kv_put`                | `PUT /kv/<key>`                     | no        | yes         | yes        |
| `kv_delete`             | `DELETE /kv/<key>`                  | no        | yes         | yes        |
| `kv_list`               | `GET /kv?prefix=`                   | yes       | no          | yes        |
| `kv_batch_get`          | `POST /batch/get`                   | yes       | no          | yes        |
| `kv_changes`            | `GET /kv-changes?prefix=`           | yes       | no          | yes        |
| `transaction_read`      | `POST /transactions/read`           | yes       | no          | yes        |
| `transaction_commit`    | `POST /transactions/commit`         | no        | yes         | no         |
| `ledger_create_account` | `PUT /ledger/accounts/<id>`         | no        | no          | yes        |
| `ledger_get_account`    | `GET /ledger/accounts/<id>`         | yes       | no          | yes        |
| `ledger_list_entries`   | `GET /ledger/accounts/<id>/entries` | yes       | no          | yes        |
| `ledger_transfer`       | `POST /ledger/transfers`            | no        | yes         | yes        |
| `whoami`                | `GET /whoami`                       | yes       | no          | yes        |

`tools/list` gives each tool's arguments as a JSON Schema (snake_case:
`if_version`, `if_absent`, `ttl`, `idempotency_key`, `account_id`,
`transfer_id`, ...). Arguments that do not match it answer a tool error
`invalid_request` naming the argument, before any request is made.

- **Idempotency.** `kv_put`, `kv_delete` and `transaction_commit` take an
  optional `idempotency_key`; without one, a key is generated for the
  call (`mcp-<uuid>`). Either way the result, and an error result, carry
  it as `idempotencyKey`: after an unknown outcome, call again with it.
  `ledger_transfer` requires its `transfer_id`, which is the transfer's
  idempotency key, as on the route.
- **Results.** A tool's result has the route's JSON answer as
  `structuredContent` and as JSON text in `content`, with what the route
  says in headers added: `replayed`, a read's `version`, `snapshot` and
  `expiresAt`, an account's `created`. `kv_get` answers `found: false`
  for a missing key, returns values up to 1 MiB (larger ones are
  described, not returned) and binary values in base64.
- **Errors.** An error the route answers is a tool result with `isError:
true` and the route's [error body](#errors) as it is (`error`,
  `reason`, `requestId`, and any other field), plus its HTTP `status` and
  `retryAfter` in seconds when it had one. Protocol mistakes (a bad
  message, an unknown method or tool) are JSON-RPC errors.
- **Limits.** A request body may be up to 8 MiB plus 64 KiB, room for the
  largest transaction commit.

#### MCP resources and prompts

`resources/read` is answered like a tool call: by the data route below,
in the Worker, with the caller's token and scope, so a resource outside
the scope is refused as the route refuses it (a JSON-RPC error `-32602`
whose `data` is the route's [error body](#errors) and `status`). A key
that does not exist is `-32002` (resource not found).

| Resource URI                                      | Route                                   |
| ------------------------------------------------- | --------------------------------------- |
| `stratadb://whoami`                               | `GET /whoami`                           |
| `stratadb://kv/{key}`                             | `GET /kv/<key>`                         |
| `stratadb://kv-list/{prefix}`                     | `GET /kv?prefix=` (100 keys, no values) |
| `stratadb://ledger/accounts/{account_id}`         | `GET /ledger/accounts/<id>`             |
| `stratadb://ledger/accounts/{account_id}/entries` | `GET /ledger/accounts/<id>/entries`     |

The key, prefix or account id is percent-encoded in the URI, as
`resources/templates/list` gives the templates. A value comes as `text`
when its content type is text, else base64 as `blob`; one over 1 MiB is
described in a small JSON text (`omitted`, `size`) instead. `resources/list`
lists `stratadb://whoami` and one `kv-list` resource per key prefix of the
token's scope (none for a token with every key): browsable roots, never
every key.

There are no subscriptions (`resources/subscribe` is not offered, and
answers "method not found"). Notifications would need a long-lived `GET
/mcp` stream tied to a session, and this server keeps none: an isolate
holds nothing between requests, and a session kept in KV would be
eventually consistent. Follow changes with the `kv_changes` tool instead:
it long-polls for up to 25 seconds from a cursor that survives any
reconnect.

`prompts/list` offers three prompts, each a short recipe in text that
names the tools to use: `safe_write` (`key`, optional `change`: read,
write with `if_version`, retry with the same idempotency key),
`reconcile_ledger` (`account_id`: page through the entries and compare
with the balance, moving no money) and `work_queue` (`queue`, optional
`task`: the queue tools when the server has them, else a claim per item
with `transaction_commit`). Arguments are strings of at most 512
characters.

### OAuth for MCP

So that a hosted agent (a claude.ai custom connector, another MCP client
that follows the
[MCP authorization specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization))
can connect to `/mcp` without being handed a token, the Worker can act as
an OAuth 2.1 authorization server for it. It is off unless the operator
sets `oauthEnabled` in the [runtime configuration](#operations); while it
is off, none of the paths below is served (they answer like any unknown
path: 401 without a token, 404 with one) and no OAuth token is accepted.

An OAuth access token is a delegation of a data token the operator already
gave out: on the consent page, a person types a client token (or
`API_TOKEN`), proving they hold it, and the application gets a token that
acts as that client, with its scope or a narrower one, **on `/mcp`
only**. It opens no data route, no `/admin`, and no other deployment
(it is bound to this origin's `/mcp`, RFC 8707). `GET /whoami` (and the
`whoami` tool) shows `auth: "oauth"`.

These are the only paths served without a bearer token besides
`/health`. Each request is rate limited per client address first.

| Method | Path                                          | Purpose                                                                      |
| ------ | --------------------------------------------- | ---------------------------------------------------------------------------- |
| GET    | `/.well-known/oauth-protected-resource[/mcp]` | Protected resource metadata (RFC 9728): the resource is `https://<host>/mcp` |
| GET    | `/.well-known/oauth-authorization-server`     | Authorization server metadata (RFC 8414)                                     |
| POST   | `/oauth/register`                             | Dynamic client registration (RFC 7591), public clients only                  |
| GET    | `/oauth/authorize`                            | The consent page: authorization code with PKCE `S256`                        |
| POST   | `/oauth/authorize`                            | The consent form; redirects back with `code`, `state` and `iss`              |
| POST   | `/oauth/token`                                | `authorization_code` and `refresh_token` grants                              |
| POST   | `/oauth/revoke`                               | Revocation (RFC 7009): revokes the token's whole grant                       |

A `401` from `/mcp` carries
`WWW-Authenticate: Bearer resource_metadata="https://<host>/.well-known/oauth-protected-resource/mcp"`,
which is where an MCP client starts.

- **Registration** takes JSON (at most 8 KiB): `redirect_uris` (1 to 5,
  each `https`, or `http` to `localhost`, `127.0.0.1` or `[::1]`, no
  fragment, at most 512 characters), `client_name` (at most 64
  characters), and `grant_types` / `response_types` if given only
  `authorization_code`, `refresh_token` and `code`. Every client is
  public: the answer's `token_endpoint_auth_method` is `none` whatever was
  asked, and no secret is issued; PKCE proves the client. A registration
  no grant uses is kept a day, one in use 90 days from its latest token.
  Client ids that are URLs (client ID metadata documents) are not
  supported: the Worker fetches nothing.
- **Authorization** (a GET of `/oauth/authorize`) requires `response_type=code`,
  a registered `client_id`, a `redirect_uri` registered for it exactly
  (it may be left out when only one is registered),
  `code_challenge_method=S256` and a `code_challenge`; `plain` and a
  missing challenge are refused. `resource`, when given, must be this
  server's `https://<host>/mcp`; `state` (printable ASCII, at most 512
  characters) is returned as it was. An unknown client or a redirect URI
  it did not register is shown an error page and never redirected to;
  other mistakes are sent back to the redirect URI as `error`
  (`invalid_request`, `unsupported_response_type`, `invalid_target`).
- **The consent page** is plain HTML with no script and no external
  resource, a strict `Content-Security-Policy` (no framing), and
  `X-Frame-Options: DENY`. It names the application (as it registered
  itself) and the host it will send you back to, and takes a stratadb
  token and optional narrowing: read-only, a lower ledger access, key
  prefixes that each lie under one of the token's own. The form is bound
  to the browser that opened it (a `__Host-` cookie, `SameSite=Strict`)
  and answers once; one posted from another origin is refused. A wrong
  token shows the form again; the token is never shown back, stored or
  logged. The admin token and an OAuth token are refused there.
- **Tokens** (a form-encoded POST to `/oauth/token`, `client_id` in the body):
  the code lives 60 seconds and is single-use (presenting it again
  revokes the tokens it gave); `redirect_uri` must be the one the code was
  asked for and `code_verifier` must match. The answer is
  `{ "access_token", "token_type": "Bearer", "expires_in": 3600, "refresh_token" }`.
  An access token (`sdbo_...`) lives an hour; a refresh token (`sdbr_...`)
  30 days and is rotated at each use: presenting a used one revokes the
  whole grant. Errors are RFC 6749's JSON (`invalid_grant`,
  `invalid_client`, `invalid_request`, `unsupported_grant_type`,
  `invalid_target`) with status 400. Only SHA-256 digests of codes and
  tokens are stored (in Workers KV).
- **Revocation**: deleting the client whose token authorized a grant
  revokes it (`DELETE /admin/clients/<name>`), as do a POST to
  `/oauth/revoke` (`token` and `client_id`), `DELETE /admin/oauth/grants/<client>` (every
  grant that client's token made) and `DELETE /admin/oauth/grants/<client>/<grant>`.
  `GET /admin/oauth/grants` (`?client=` to filter) lists grants: client,
  grant id, the application's id and name, when, read-only and ledger
  access, never a token. As for client tokens, a revocation reaches every
  location within about two minutes. Turning `oauthEnabled` off refuses
  every OAuth token at once (within the configuration's 90 seconds). A
  grant made with `API_TOKEN` (client `default`) is revoked only from
  `/admin` or by turning OAuth off; rotating `API_TOKEN` does not revoke it.
- **Not exact under races.** Workers KV has no conditional write, so a
  code or refresh token redeemed twice at the same moment in two places
  can both succeed; only by someone who holds it (and, for a code, its
  PKCE verifier).

### Operations

| Request                                 | Success | Notes                                                        |
| --------------------------------------- | ------- | ------------------------------------------------------------ |
| `GET /admin/shard-map`                  | 200     | the authoritative map and moves in progress                  |
| `POST /admin/rebalance`                 | 202     | body `{ "shardCount": n }`, 1 to 64                          |
| `DELETE /admin/rebalance`               | 202     | abort the moves that have not committed                      |
| `POST /admin/restore-keys`              | 200     | `{ "from", "keys" or "prefix" }`: put keys back from a copy  |
| `POST /admin/cluster-restore`           | 200     | `{ "suffix", "time" }`: restore every shard, consistently    |
| `POST /admin/cluster-restore/promote`   | 200     | `{ "suffix" }`: put those copies into service at once        |
| `DELETE /admin/cluster-restore?suffix=` | 200     | delete those copies                                          |
| `GET /admin/audit`                      | 200     | invariant check; `?deep=true` checks transfers               |
| `GET /admin/config`                     | 200     | the runtime configuration in use                             |
| `PUT /admin/config`                     | 200     | replace the runtime configuration                            |
| `GET /admin/orphan-sweep`               | 200     | where the sweep of unreferenced large-value objects stands   |
| `POST /admin/orphan-sweep`              | 200     | run that sweep now for a bounded time; answers what it did   |
| `GET /admin/clients`                    | 200     | named API clients (never their tokens)                       |
| `POST /admin/clients`                   | 201     | create a client; answers its token, once                     |
| `DELETE /admin/clients/<name>`          | 204     | revoke a client's token                                      |
| `GET /admin/oidc`                       | 200     | `{ "oidc" }`: the Workers OIDC settings, or `null`           |
| `PUT /admin/oidc`                       | 200     | replace them: issuer, audience, keys, subject bindings       |
| `DELETE /admin/oidc`                    | 204     | turn Workers OIDC tokens off                                 |
| `GET /admin/oauth/grants?client=`       | 200     | `{ "grants" }`: [OAuth grants](#oauth-for-mcp), never tokens |
| `DELETE /admin/oauth/grants/<client>`   | 200     | `{ "revoked" }`: revoke every OAuth grant of a client        |
| `DELETE /admin/oauth/grants/<c>/<id>`   | 200     | revoke one OAuth grant                                       |

`POST /admin/clients` takes `{ "name", "scope"? }` (a name of 1 to 32
lowercase letters, digits and `-`, not `default` or `admin`, which name
the deployment's own tokens; the scope as in
[Per-client tokens and scopes](#per-client-tokens-and-scopes), with
`readOnly` for a client that may only read) and answers
`{ "name", "token", "scope" }`. Its body may be up to 77,410 bytes, room
for the largest valid scope however its strings are escaped.
`PUT /admin/oidc` takes `{ "issuer", "audience", "keys", "subjects" }`
(up to 16,384 bytes): the issuer as above; the audience the binding was
configured with; 1 to 4 EC P-256 public keys as JWKs (`kty`, `crv`, `kid`,
`x`, `y`, optional `alg: "ES256"` and `use: "sig"`; a private key is
refused); and up to 20 `{ "subject": "worker:<WORKER_ID>", "client" }`
bindings, each subject once. It answers what it stored. Changes reach
every location within about 90 seconds, as for the configuration.

`GET /admin/clients` lists
names, creation times and scopes. KV has no "create if absent": creating
a name is checked, written and then read back, and of two creations of
one name at once the one whose write lost usually answers `409
client_exists`. Not always: the read-back catches only a write that
landed between the other's write and its read, so two creations even
from the same location can both answer 201 (and two from different
locations, within KV's propagation delay of about a minute, more often
do), the later replacing the earlier's token, which then no longer
works. After creating a client, list the clients and check that its
`createdAt` is the one you were answered, or make a request with the new
token; if creations may have overlapped, delete the client and create it
again. Put [Cloudflare
Access](https://developers.cloudflare.com/cloudflare-one/applications/)
in front of `/admin` if you can: then a leaked admin token alone is not
enough.

The runtime configuration lives in Workers KV and can be changed without a
deploy. Changes reach all locations within about 90 seconds (KV's edge
cache of 60 seconds plus each isolate's copy of 30).

| Field                | Default | Meaning                                                                  |
| -------------------- | ------- | ------------------------------------------------------------------------ |
| `cacheEnabled`       | `true`  | whether key-value reads may use the Cache API                            |
| `maxStaleSeconds`    | `30`    | cap on `max-stale` a client may ask for; 0 disables                      |
| `readOnly`           | `false` | maintenance mode: writes answer 503 with Retry-After                     |
| `rateLimitEnabled`   | `true`  | whether per-client rate limiting is applied                              |
| `orphanSweepEnabled` | `true`  | whether the orphan sweep runs (may be left out: on)                      |
| `oauthEnabled`       | `false` | whether [OAuth for MCP](#oauth-for-mcp) is served (may be left out: off) |

The orphan sweep puts the R2 objects of large values that no version
references (the leftovers of writes that died or ended without knowing
their outcome) in the trash, once they are a day old; they are deleted 32
days later. It runs every hour from a Cron Trigger and stops in read-only
mode. `POST /admin/orphan-sweep` runs it at once, starting a new pass if
none is under way, and answers
`{ "outcome", "at", "pages", "scanned", "young", "referenced", "trashed", "trashedBytes" }`
for that run; `outcome` is `swept` (more to do), `pass_finished`, `idle`,
`read_only`, `disabled`, `busy`, `waiting_for_moves` or `failed`.
`GET /admin/orphan-sweep` answers
`{ "passStartedAt", "current", "resumed", "nextPassAt", "lastPass", "lastRun", "minAgeMs" }`.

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
runbook first). A restore's answer includes `replacedAt`: when the source
replaced the restored state (its first change after the restore point, in
milliseconds), or null when R2 had none yet. A finished copy's `backup`
status shows `restoredReplacedAt` (that time, or the time of the restore
when it was null): promotion is refused with 409 `promotion_refused` once
it is 30 days old or more, since the R2 objects of large values the copy
may refer to are then about to be deleted, and for a copy restored by a
version from before the field (null).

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
- **Rate limiting.** 600 requests per minute per client (the one its
  token belongs to), and 600 failed authentications per minute per client
  address, so guessing tokens is throttled; 429 with `Retry-After` beyond
  that. While an address is over that limit, a client token it sends is
  counted before it is looked up (so `API_TOKEN` and recently seen clients
  are not held up, but an uncached client token from that address may be
  refused with 429). Authenticated traffic is not counted by address, because callers
  can share one (Workers in other accounts reach the public hostname from
  a shared egress address). `/health` is exempt.
  Calls over a service binding have no client address; they get 6,000 a
  minute per caller name (`x-stratadb-caller`, or "untagged"), enough for
  any normal load and low enough to cut off a caller stuck in a loop. The
  caller chooses its own name, so this budget guards against runaway
  Workers of the same account, not against one that means harm. Nor do
  tokens and scopes: any Worker on the same Cloudflare account can bind
  the Durable Object namespaces themselves (`SHARD`, `DIRECTORY`,
  `COORDINATOR`, by `script_name`) and call their methods, operator
  actions included, without a token. Deploy stratadb to an account whose
  Workers you trust as you trust the admin token (THREAT-MODEL.md, N2).
- **Responses** carry `x-content-type-options: nosniff` and are `no-store`
  unless a route allows revalidated reuse.

## Errors

Every error answers `{ "error": "<code>", "reason": "<text>", "requestId",
"retryable": <bool>, "hint": "<text>" }`. Branch on `error`, never on
`reason` or `hint` (their wording can change). The TypeScript client
exposes these as `StrataError.code`, `.retryable` and `.hint`.

`retryable` and `hint` are fixed per code (the table below), so they
never repeat anything the request named. `retryable` is `true` only when
sending the **same** request again (a write with the same
`Idempotency-Key`), after `Retry-After` where there is one, can succeed;
`false` when something must change first: the request, the token, the
data it was based on (re-read, then send a new request) or the
deployment's settings. `hint` is one sentence on what to do next, written
for programs and agents. Servers before these fields send neither: treat
a missing `retryable` by the code, as the "Retry?" column says.

**Outcome known** means nothing was changed, so the request can be fixed
or retried freely. **Outcome unknown** means a write may or may not have
been applied: retry it with the **same** `Idempotency-Key`, never a new
one. Reads never change anything, so for a read every error is "known".

| Code                       | Status | Retry?                      | Meaning                                                     | `retryable` | `hint`                                                                                                                   |
| -------------------------- | ------ | --------------------------- | ----------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------ |
| `invalid_request`          | 400    | no, fix the request         | malformed input; `reason` says what                         | `false`     | Fix the request as the reason says, then send it again.                                                                  |
| `unauthorized`             | 401    | no                          | missing or wrong token                                      | `false`     | Send a valid token as Authorization: Bearer; a revoked client token stays refused.                                       |
| `forbidden`                | 403    | no                          | the token's scope does not allow this key or ledger action  | `false`     | This token's scope does not allow this; GET /whoami lists what it may use.                                               |
| `not_found`                | 404    | no                          | no such key, route, shard or client                         | `false`     | Nothing exists there; check the route, or create the resource first.                                                     |
| `account_not_found`        | 404    | no                          | no such ledger account                                      | `false`     | Open the account first (PUT on the account), then send this again.                                                       |
| `method_not_allowed`       | 405    | no                          | see the `Allow` header                                      | `false`     | Use one of the methods the Allow header lists.                                                                           |
| `account_conflict`         | 409    | no                          | the account exists with a different kind                    | `false`     | The account exists with another kind; use it as it is or choose another id.                                              |
| `idempotency_conflict`     | 409    | no, use a new key           | the key was used before for a different request             | `false`     | That Idempotency-Key was used for a different request; send this one under a new key.                                    |
| `transaction_conflict`     | 409    | yes, after re-reading       | a key changed since it was read; nothing was written        | `false`     | Nothing was written: re-read the keys, then commit with their current versions under a new Idempotency-Key.              |
| `rebalance_in_progress`    | 409    | later                       | operator: one rebalance at a time                           | `true`      | One rebalance runs at a time: retry once the running one has finished.                                                   |
| `backup_incomplete`        | 409    | no                          | operator: the backup cannot reach that point                | `false`     | The backup cannot reach that point; choose an earlier one.                                                               |
| `snapshot_in_progress`     | 409    | later                       | operator: a snapshot is already running                     | `true`      | A snapshot is already running: retry once it has finished.                                                               |
| `restore_target_not_empty` | 409    | no                          | operator: restore only into a new shard                     | `false`     | Restore only into a new, empty shard.                                                                                    |
| `client_exists`            | 409    | no                          | operator: that client name is taken                         | `false`     | That client name is taken: delete the client first or choose another name.                                               |
| `promotion_refused`        | 409    | no                          | operator: the copy cannot be put into service; see `reason` | `false`     | The copy cannot be put into service as it is; the reason says why.                                                       |
| `snapshot_expired`         | 410    | no, read without `snapshot` | that snapshot is older than five minutes                    | `false`     | Read again without the snapshot, which is older than old versions are kept.                                              |
| `cursor_expired`           | 410    | no, read again, new cursor  | the change feed's history after that cursor is gone         | `false`     | The history after that cursor is gone: read the keys again, then follow changes from a new cursor.                       |
| `precondition_failed`      | 412    | after re-reading            | `If-Match` / `If-None-Match` failed; nothing was written    | `false`     | Nothing was written: re-read the key, then write again with its current ETag.                                            |
| `payload_too_large`        | 413    | no                          | over a size limit                                           | `false`     | Send less: GET /whoami lists the size limits.                                                                            |
| `insufficient_funds`       | 422    | no                          | a user account would go negative; nothing moved             | `false`     | Nothing moved: credit the account first or transfer a smaller amount, under a new transfer id.                           |
| `balance_limit_exceeded`   | 422    | no                          | a balance would pass 4 x 10^15                              | `false`     | Nothing moved: transfer a smaller amount, under a new transfer id.                                                       |
| `keys_not_colocated`       | 422    | no                          | a transaction read spans slots; use one hash tag            | `false`     | Read only keys of one slot together: give them the same {hash tag}.                                                      |
| `rate_limited`             | 429    | after `Retry-After`         | too many requests; nothing was done                         | `true`      | Slow down: retry after the Retry-After header's seconds, a write with the same Idempotency-Key.                          |
| `read_only`                | 503    | after `Retry-After`         | maintenance mode; nothing was written                       | `true`      | The deployment is in maintenance mode and nothing was written: retry the write later; reads still work.                  |
| `key_locked`               | 503    | after `Retry-After`         | a transaction is applying to that key; nothing was done     | `true`      | Nothing was done: retry after the Retry-After header's seconds.                                                          |
| `stale_map`                | 503    | after `Retry-After`         | the slot just moved; nothing was done                       | `true`      | Nothing was done: retry after the Retry-After header's seconds.                                                          |
| `slot_migrating`           | 503    | after `Retry-After`         | the slot is moving; nothing was done                        | `true`      | Nothing was done: retry after the Retry-After header's seconds.                                                          |
| `overloaded`               | 503    | same key, after Retry-After | the shard is too busy; **outcome unknown** for a write      | `true`      | The service is busy and the outcome is unknown: retry after Retry-After with the same Idempotency-Key.                   |
| `transfer_in_progress`     | 503    | same key                    | **outcome unknown** until the transfer finishes (soon)      | `true`      | The outcome is unknown until the first attempt finishes: retry after Retry-After with the same Idempotency-Key.          |
| `unavailable`              | 503    | same key                    | **outcome unknown**: a write may have been applied          | `true`      | The outcome is unknown: retry after Retry-After with the same Idempotency-Key.                                           |
| `misconfigured`            | 503    | after the operator fixes it | the deployment's settings are invalid; nothing was done     | `false`     | The deployment's settings are invalid and nothing was done; an operator must fix them.                                   |
| `transaction_not_prepared` | 500    | same key, then report it    | internal: a commit's part was not prepared                  | `true`      | An internal error with the outcome unknown: retry with the same Idempotency-Key, and report the requestId if it repeats. |
| `transfer_not_prepared`    | 500    | same key, then report it    | internal: a transfer's leg was not prepared                 | `true`      | An internal error with the outcome unknown: retry with the same Idempotency-Key, and report the requestId if it repeats. |
| `slot_state_conflict`      | 500    | no                          | internal: a slot was not in the state a step needed         | `false`     | The slot is not in the state this step needs; read the shard map, and report the requestId if a data request sees this.  |
| `internal`                 | 500    | same key, then report it    | a bug; the log line with the `requestId` says more          | `true`      | An internal error with the outcome unknown: retry with the same Idempotency-Key, and report the requestId if it repeats. |

The Worker already retries internal hiccups (a moved slot, a restarted
shard) before answering, so a 503 reaching you means they persisted. The
codes `transaction_not_prepared`, `transfer_not_prepared` and
`slot_state_conflict` are internal and answer 500 if ever seen.

A read-only client's write, and a write outside a token's scope, is a 403
`forbidden`; `GET /whoami` says which applies.

Treat a write's outcome as unknown after any 5xx except `read_only`,
`key_locked`, `stale_map`, `slot_migrating` and `misconfigured`: that includes the
internal codes, `overloaded` (an earlier attempt inside the Worker may
have been applied), and an answer without a code, such as a 502, 504 or
524 from Cloudflare or an HTML 500 page. The TypeScript client's
`outcomeUnknown` follows this rule, and also counts no answer and a
success whose body is not JSON (`bad_response`).
