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

Two request headers tie a request to the caller's own records, and
change nothing else: an `x-request-id` of 1 to 64 of `A-Z a-z 0-9 _ -`
is logged as `clientRequestId` beside stratadb's own request id (which
is always new, never the caller's), and a W3C `traceparent`
(`00-<32 hex>-<16 hex>-<2 hex>`, lower-case, neither id all zeros) is
logged by its trace id alone, as `traceId`. A malformed one is ignored
and the request goes on. `tracestate` is not read
([Observability](#observability-and-limits)).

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
`{ "status": "ok", "version": "<id>", "serverVersion": "0.2.1", "jurisdiction": null }`:
the id of the Worker version that served it, or `null` where the runtime
gives none (`npm run dev`, or a Worker without the version metadata
binding), the server's release (`serverVersion`, from 0.2.0 on; the
features it serves are only in the authenticated
[`GET /whoami`](#who-am-i)), and
the jurisdiction its data is kept in (`"eu"`, `"us"`, `"fedramp"`, or
`null` for none; [deploying](deploying.md#data-residency)). It answers 503
with `"status": "misconfigured"` and a `reason` when the jurisdiction
setting is invalid, or when this Worker has found that it differs from
the one the data is in; every other route then answers 503
`misconfigured`. `GET /` answers `{ "service": "stratadb" }` to any data
token.

Errors are listed, with whether to retry, under [Errors](#errors).

### Dry runs

Every key-value and ledger write takes a **dry run**: send `X-Stratadb-Dry-Run: true` and the
request is checked exactly as the write would be (authentication, rate
limit, scope, validation, its conditions, balances and limits, the
`Idempotency-Key`'s earlier use) and answered with what it would do,
writing nothing: no data, no change-feed or export record, no
idempotency record, no R2 object, no cache invalidation, no hold. The
routes that have one:

| Request                     | Dry-run answer (200)                                          |
| --------------------------- | ------------------------------------------------------------- |
| `PUT /kv/<key>`             | `{ "dryRun": true, "key", "outcome", "version" }`             |
| `DELETE /kv/<key>`          | `{ "dryRun": true, "key", "outcome" }`                        |
| `POST /transactions/commit` | `{ "dryRun": true, "outcome", "snapshots", "versions", ... }` |
| `PUT /ledger/accounts/<id>` | `{ "dryRun": true, "outcome", "account" }`                    |
| `POST /ledger/transfers`    | `{ "dryRun": true, "outcome", "transfer" }`                   |
| `POST /kv-undo`             | `{ "dryRun": true, "outcome", "keys", "snapshots" }`          |
| `POST /changesets`          | `{ "dryRun": true, "outcome": "would_stage", "diff" }`        |
| `POST /sagas`               | `{ "dryRun": true, "outcome": "would_run", "steps" }`         |

`outcome` is what the write would answer: `created` or `updated` for a
put (with the `version` it would get), `deleted` or `absent` for a
delete, `committed` for a commit or a transfer, `created` or `existed`
for an account, `undone` or `nothing_to_undo` for an undo,
`would_stage` for a change set (with its `diff`; nothing staged), and
`would_replay` when the `Idempotency-Key` (or transfer id) was used
before for the same request, so the write would answer the stored result. A
transfer that the client's policy would hold for approval answers
`would_pend_approval` (its accounts and funds checked as for any other;
nothing proposed, nothing held).
A refusal is the write's own error: 412 `precondition_failed`, 409
`transaction_conflict` or `idempotency_conflict`, 422
`insufficient_funds`, 403 `forbidden`, and so on.

A dry run is a check at one moment, **not a reservation**: the write sent
next may still be refused, because someone else wrote the key or spent
the money meanwhile. A commit across slots and a transfer across shards
are checked on each slot or account's own shard, without the two-phase
commit; the one refusal that misses is a transfer id reused for two other
accounts while the coordinator that ran the first still remembers it
(see [Ledger](#ledger)). A commit's dry run across slots answers no
`versions`.

A read-only client may dry-run, and so may anyone while the deployment
is in read-only mode: nothing is written, and the shard enforces it (the
header selects a rehearsal that the shard rolls back). A dry run counts
against the rate limit like any request, but never against a client's
[budget](#guard-rails-for-agents). The header on a route without a
dry run (a read, `POST /batch/get`, a lease or queue route, `/tokens`,
`/branches` and everything under it, `POST /sagas/<id>/cancel`, an
operator route),
or with a value
other than `true` or `false`, answers 400 `invalid_request`, and the
request is not carried out.

### Who wrote what

Every change records the **client** whose token made it: the client's
name, `default` for `API_TOKEN`, `admin` for an operator's
[restore of keys](#backup-and-restore). It comes from the token alone,
never from the request. It appears as `by` on each change of the
[change feed](#key-value) and on each [ledger entry](#ledger), and as
`createdBy` on an account; it is `null` for changes made before stratadb
recorded it. `GET /kv-changes?prefix=<p>&cursor=<c>&by=<client>` follows
only the changes that client made under `p` (the cursor still moves past
the others, so a page may be empty and have `more`). The filter is a
narrowing of the feed: a token reads it only under the prefixes it may
already read, where it sees the names of every client that wrote there.
There is no listing of what one client did across the whole deployment
(that would read every slot): follow the feed of each prefix it may
write, with `by`, or read its accounts' entries. Leases and queue items
record no client: a lease names its `holder`. A [token a client
minted](#guard-rails-for-agents) writes as its client: its changes carry
the client's name, and the token's id is only in the request log
(`tokenId`).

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
  it is routed, so it changes nothing, but for a [dry run](#dry-runs) of
  a write, which writes nothing either. `false` (the default, and what a
  client created before the flag is) leaves its other limits as they
  are. It narrows the rest of the scope, never widens it: a read-only
  client that should read the ledger still needs `ledger: "read"` or
  more. A Worker that authenticates with a Workers OIDC token is the
  client it is bound to, read-only or not. A scope cannot be changed in
  place: delete the client and create it again, which issues a new
  token. A client deleted and created again is a new client, even
  within the same millisecond: nothing the old one held (its minted
  tokens, OAuth grants, OIDC bindings, sagas, change sets and branches)
  stands for it. The old one's change sets and sagas are another
  client's: 404, not listed, and 409 `idempotency_conflict` under an
  `Idempotency-Key` the old one staged or started them with. Give an AI agent, or anything that only looks, a read-only
  client: a token that leaks or is misused then writes nothing.

Without a scope a client may use every key and every account, and has
ledger `"write"`. Besides a scope, an operator may give a client a
**policy**: transfer approvals, a spend and write budget, and the right
to mint tokens for sub-agents ([Guard rails for
agents](#guard-rails-for-agents)).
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
  say) so they never collide. A [change set](#change-sets)'s key is the
  client's own either way: two clients may stage under the same key.

### Who am I

`GET /whoami` answers what the calling token may do, and reads nothing
stored but its client's counters and whether it is suspended, so a
program (an AI agent above all) can find out before it tries instead of
learning from 403s:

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
  "policy": {
    "approval": null,
    "budget": null,
    "delegation": false,
    "requireChangesets": null,
    "exactSuspension": false
  },
  "budget": { "client": null, "token": null },
  "delegatedFrom": null,
  "token": null,
  "expiresAt": null,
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
  "readOnly": false,
  "suspended": null,
  "serverVersion": "0.2.1",
  "features": ["activity", "approvals", "changes", "changesets", "..."]
}
```

- `client`: the client's name, or `"default"` for `API_TOKEN`.
- `auth`: `"api-token"` (`API_TOKEN` or `API_TOKEN_NEXT`),
  `"client-token"` (`sdb_...`), `"delegated-token"` (a token a client
  minted, `sdbt_...`), `"oidc"` (a Workers OIDC token, below) or
  `"oauth"` (an [OAuth](#oauth-for-mcp) access token, through the MCP
  tool `whoami` or the resource `stratadb://whoami`).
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
- `policy`: the client's guard rails ([Guard rails for
  agents](#guard-rails-for-agents)): `approval` (`null`, or
  `{ "transferOverMinor", "accounts", "ttlSeconds" }`), `budget` (`null`,
  or `{ "transferMinorPerDay", "writesPerHour" }`) and `delegation`. A
  minted token shows its parent's, with `delegation: false`.
- `budget`: where the budgets stand now: `client` for the client's,
  `token` for a minted token's own, each `null` for none or
  `{ "transfer"?, "write"? }` of `{ "limit", "used", "remaining",
"resetAt" }` (`used` and `remaining` `null` when the counter could not
  be read).
- `delegatedFrom`, `token`, `expiresAt`: for a minted token, the client
  that minted it, the token's `{ "id", "label", "expiresAt", "budget" }`,
  and when it stops working (milliseconds since the epoch); `null`
  otherwise.
- `readOnly`: `true` while the deployment is in maintenance mode, when
  every write answers 503 `read_only` (to every token).
- `suspended`: `{ "since", "until", "scope" }` (times in milliseconds
  since the epoch; `until` `null` until an operator resumes it) while an
  operator has [suspended](#suspending-a-client) the client, when its
  writes (`scope: "writes"`), or every other request of it (`"all"`),
  answer 403 `client_suspended`; `null` otherwise (always for
  `API_TOKEN`). A suspended client may still call
  `/whoami`, to learn why it is refused; it never shows the operator's
  reason.
- `serverVersion`: the server's release, in Semantic Versioning (the
  [changelog](../CHANGELOG.md) lists them; also on `GET /health` and in
  the MCP `serverInfo`). Absent from servers before 0.2.0.
- `features`: what this server serves, by stable names, so that a client
  can tell before it calls instead of meeting a 404. They depend on the
  code only, never on the configuration: a feature an operator has not
  set up still answers its own error (`search_unavailable`). Absent
  before 0.2.0; a name keeps its meaning, and new ones are added:
  `activity` (`GET /me/activity`), `approvals` (transfers held for
  approval, `GET /ledger/transfers/<id>`), `branches` (`/branches`), `changes`
  (`GET /kv-changes`), `changesets` (`/changesets`), `dry-run`
  (`X-Stratadb-Dry-Run`), `leases` (`/leases`), `mcp` (`POST /mcp`),
  `placements` (tenant placement, an operator's), `queues` (`/queues`),
  `sagas` (`/sagas`),
  `schemas` (`GET /schemas`), `search` (`POST /search`), `tokens`
  (`/tokens`), `undo` (`POST /kv-undo`).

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

### Guard rails for agents

Four things let an operator give an AI agent real power and still keep
it in bounds: approvals, budgets, tokens for sub-agents, and
[change sets](#change-sets) (`requireChangesets`: writes under some
prefixes wait for a person's review). [Key schemas](#key-schemas) keep
the values an agent writes in shape. They are set on the client, as its `policy`, when it is
created (`POST /admin/clients`, [Operations](#operations)); a client
without one (and every client created before policies) has none of
them, and `API_TOKEN` has none. A fifth, `exactSuspension: true`, makes
a [suspension](#suspending-a-client) of the client take hold the moment
the operator's call answers, at the cost of one Durable Object call
before each write (a client with `writesPerHour` already pays it, and
is exact without it):

```json
{
  "name": "treasury-agent",
  "scope": { "ledger": "write", "accounts": ["treasury:"] },
  "policy": {
    "approval": { "transferOverMinor": 100000, "ttlSeconds": 86400 },
    "budget": { "transferMinorPerDay": 5000000, "writesPerHour": 2000 },
    "delegation": true,
    "requireChangesets": { "prefixes": ["{config}:"] }
  }
}
```

**Approvals.** A transfer of more than `transferOverMinor` out of an
account under `approval.accounts` (every account when left out) is not
executed: it is proposed. The money is reserved at once (both legs held,
as in a two-phase commit, so it cannot be spent twice) and the request
answers **202** `{ "status": "pending_approval", "approvalId",
"transferId", "expiresAt" }`. An operator lists the pending approvals
(`GET /admin/approvals`) and approves one (it commits, exactly once,
under its transfer id) or rejects it (its holds are released; nothing
moves). One not decided within `ttlSeconds` (60 to 604,800, default
86,400) expires and is released the same way. Exactly one of approve,
reject and expiry takes effect, even when they race.

- Sending the transfer again with the same `Idempotency-Key` answers the
  same 202 while it waits, the transfer (200 with `Idempotent-Replayed:
true`) once approved and committed, and 409 `approval_refused` once
  rejected or expired, for as long as the coordinator remembers it (a day
  after the decision). Never send it under a new id to "unstick" it: that
  is a second transfer, proposed again.
- `GET /ledger/transfers/<id>` says where it stands: `{ "transferId",
"fromAccount", "toAccount", "amount", "status", "approvalId", "client",
"requestedAt", "expiresAt", "failure" }`, `status` one of
  `pending_approval`, `approved`, `preparing`, `committing`, `committed`,
  `aborting`, `aborted`, `rejected` or `expired`. It needs ledger access
  `read`, and a client with account prefixes reads only transfer ids (and
  debited accounts) under them. Any transfer run by a coordinator is
  found, for a day after it ended; one run on a single shard is not
  (404): send it again with the same key to learn its outcome.
- Only the admin token decides: no data token, minted token or MCP tool
  reaches an approval's decision. A minted token's transfers wait for its
  parent's approvals.
- While a transfer waits, its accounts' shards ask its coordinator about
  the held legs every few seconds, as for any prepared transfer.

**Budgets.** `transferMinorPerDay` caps the minor units the client's
transfers may move out per UTC day; `writesPerHour` caps its write
requests (every request but a read: a `GET`, `HEAD`, `POST /batch/get`
or `POST /transactions/read`; so lease acquire, renew and release, every
queue `POST` and `DELETE`, `POST /kv-undo`, `/tokens` writes and MCP
write tools count; a [dry run](#dry-runs) does not) per UTC hour.
The windows are fixed: they reset at 00:00 UTC and on the hour. Over
either, the request is refused before it is routed: 429
`budget_exceeded`, nothing done, with `Retry-After` the seconds until the
window resets. What counts:

- A write counts when it is let through. One refused with a 4xx did
  nothing and is given back; one that succeeded, or whose outcome is
  unknown (a 5xx), stays counted.
- A transfer counts its amount once per transfer (its id, accounts and
  amount) and day: a retry of
  it is not counted again. A transfer refused for a definite reason
  (`insufficient_funds`, `account_not_found`, `forbidden`,
  `idempotency_conflict`, ...) is given back, and so is a replay of one
  moved on an earlier day (not a replay the server's own retry of this
  request met, after its first send moved the money and lost the
  answer: that stays counted, and so does a saga's start). A transfer waiting for approval counts, and a
  rejected or expired one is not given back: be conservative with what
  may have been asked.
- The counters live in a Durable Object per client, the one that also
  admits each write of a client with `writesPerHour` ([Suspending a
  client](#suspending-a-client)): a write's count is taken in the same
  call. If it cannot be reached, the request is refused (503
  `unavailable`, nothing done): budgets fail closed. A client without a
  budget never reserves anything there.
- The counters go by the client's name: one deleted and created again
  under the same name starts with what the name has used in the current
  day and hour, so creating it again never resets a budget.
- `GET /whoami` shows the limits, what is used and when each resets.

**Tokens for sub-agents.** A client with `delegation: true` may mint
short-lived tokens for its sub-agents, each at most as powerful as its
own:

| Request               | Success | Notes                                                     |
| --------------------- | ------- | --------------------------------------------------------- |
| `POST /tokens`        | 201     | `{ "label"?, "ttlSeconds"?, "scope"?, "budget"? }`        |
| `GET /tokens`         | 200     | `{ "tokens": [...] }`: the live ones, never their secrets |
| `DELETE /tokens/<id>` | 204     | revoke one; idempotent                                    |

- The token, `sdbt_<client>_<id>_<secret>`, is in the mint's answer only
  (`{ "token", "id", "label", "createdAt", "expiresAt", "scope",
"budget", "delegatedFrom" }`); stratadb stores its SHA-256.
- `scope`: each field left out is the minting token's; each given must
  be within it: key prefixes and account prefixes each starting with one
  of the minter's, ledger access no higher, and `readOnly: true` if the
  minter is read-only. Anything wider is refused, 403 `forbidden`.
- `budget`: each figure at most the minter's. The minted token's writes
  and transfers count against its own budget and its client's.
- `ttlSeconds`: 60 to 86,400 (default 3,600). At its expiry it answers 401. A client may hold 100 live minted tokens. A client deleted and made again under its name starts again: the old record's tokens no longer work, and are neither listed nor counted.
- A minted token authenticates as its client (`client` in `/whoami` is
  the client's name, with `delegatedFrom` and `expiresAt`): the client's
  rate limit, metrics, idempotency keys and approvals. Its id appears in
  the request log as `tokenId`.
- It cannot mint, list or revoke tokens (403): no chains. Nor can
  `API_TOKEN`, which has no policy. A Workers OIDC token may list and
  revoke its client's minted tokens when the client allows delegation, but
  not mint one (403): a child would outlive the OIDC token, and the issuer
  or key it was trusted by, by up to a day.
- Revoking (`DELETE /tokens/<id>`), deleting the client, or creating the
  client again revokes it; like a client token, a revocation takes up to
  about two minutes to reach every location.

### Suspending a client

An operator can stop a client without deleting it:
`POST /admin/clients/<name>/suspend` (admin token only). Its body is
optional:

- `reason`: at most 500 characters, none of them a control character;
  kept for operators, never shown to
  the client, never logged.
- `scope`: `"all"` (the default) stops everything the client does;
  `"writes"` stops its writes only, so an agent being investigated can
  still read what it did.
- `until` (milliseconds since the epoch) or `forSeconds`, not both: when
  the suspension ends by itself, at most a year away. Without either it
  lasts until the client is resumed.

**Its writes stop at once, for every client**: before the call
answers, the suspension is handed to every shard, and each shard refuses
the client's writes itself, in the same transaction as the write, so no
write of the client is applied there after the hand-over. This costs a
write nothing: the shard keeps the suspensions in memory. The answer's
`shards` says how far the hand-over got: `{ "shards", "reached",
"pending", "inDoubt" }`. A shard that could not be reached (`pending`)
is handed it again within about 10 seconds of being reachable; until
then the gate below still applies there. `inDoubt` counts the client's
parts of multi-shard writes (transfers, multi-slot commits) prepared
before the hand-over and still waiting for their coordinator's decision:
each lands if its coordinator commits it (a commit is never refused) and
is released if it aborts. During a deploy, a write sent by a Worker of
the release before this one carries no client for the shards to check,
so only the gate below stops it: `drained: true` holds for writes sent
by this release's Workers.
Its reads stop within about 10 seconds (the shards check writes only),
and, on a shard not yet reached, how fast its writes stop depends on the
client:

- **Exact clients** (a write budget in their policy, or
  `exactSuspension: true`): every write is admitted by the client's own
  Durable Object before it is routed, in the call that also counts its
  budget, so there is no cache to wait out. The suspend call waits (up to
  10 seconds) for the writes admitted before it to end, and answers
  `drained: true` once none is still running: no write of the client
  lands after the answer, on any shard. With `drained: false`, `inFlight` writes were
  still running; send the call again (it is idempotent, keeps the first
  `since` and reason, takes the `scope` and end it is given, and waits
  again). If the object cannot be reached, the write is refused (503
  `unavailable`, nothing done): exact clients fail closed.
- **Other clients**: each Worker isolate asks the client's object
  whether it is suspended at most every 10 seconds, and keeps the
  answer, for writes as for reads: a write costs no extra call on its
  way. So for up to 10 seconds after the call answers, an isolate that
  had just asked may still let the client's requests through, and a
  write let through just before may run for its own time limit (up to
  about 30 seconds) after that; but their shards refuse those writes
  once handed the suspension. The answer is `drained: true` when every
  shard was reached (`pending` 0) and none held a part in doubt
  (`inDoubt` 0): no write of the client lands after the answer.
  Otherwise `drained` is `false`, and `effectiveBy` (epoch milliseconds)
  is when the last write let through on a shard not reached has surely
  ended: the call's time plus both; send the call again. If the object
  cannot be reached and the isolate holds no answer, the request goes
  through the gate (fail open; the Worker logs `client gate
unavailable`), and a shard that holds the suspension still refuses
  its writes.
- What is stopped: every write (every request but a read, as
  [budgets](#guard-rails-for-agents) count them) of the client, by its
  client token, a Workers OIDC token bound to it, a token it minted, an
  OAuth access token it authorized, or an MCP tool call; and, with scope
  `"all"`, its reads and dry runs. Each answers 403 `client_suspended`
  (not retryable), nothing done. For a write sent with an
  `Idempotency-Key`, the message says that this request did nothing but
  an earlier attempt with the same key may already have landed.
- **Letting go stays possible**: a suspended client may still release a
  lease it holds (`POST /leases/<name>/release`), acknowledge or release
  a queue item it claimed (`POST /queues/<name>/items/<id>/ack` or
  `/release`) and revoke a token it minted (`DELETE /tokens/<id>`), so
  what it holds is not left to expire. Nothing new: no acquire, renew,
  claim, extend, enqueue or mint.
- A change set it proposed cannot be approved while it is suspended
  (403 `client_suspended`; rejecting it still works): resume it first.
  An approval races no suspension: its apply holds a ticket of the
  client's object, which the suspend call waits for. One approved before
  the suspension whose commit was not decided yet is not applied: the
  coordinator releases it (`status: "conflicted"`, `failure:
"client_suspended"`); one whose commit was decided is finished, as a
  decided commit always is. Propose and approve it again after resuming
  if it is still wanted.
- The answer is `{ "client", "suspended": true, "version", "since",
"until", "scope", "exact", "effectiveBy", "drained", "inFlight",
"shards" }`: `version` counts the changes of the client's suspension
  (each suspend and resume takes the next);
  `exact` says which kind of client it is; `effectiveBy` is, for an
  exact client, when it drained (`null` while not drained); for another,
  when every request of the client is surely refused: the time described
  above, or, once drained, the call's time plus the 10 seconds an
  isolate keeps its answer (its reads, and the requests that write to no
  shard, such as staging a change set, until then). `shards` is `null`
  only when the hand-over could not be made at all. A write whose outcome is unknown (a 503
  after it reached a coordinator, say) may still be finished by the
  service, as for any client: it was admitted before the suspension.
- `GET /whoami` keeps working and shows `suspended: { "since", "until",
"scope" }`, so an agent can tell why it is refused, and until when.
- **The end**: once `until` passes, the suspension stops nothing, with
  no operator action: an exact client's writes are admitted again at
  once, everything else within 10 seconds. A suspension that has ended
  is replaced whole by the next one.

`POST /admin/clients/<name>/resume` lifts it (`{ "client",
"suspended": false, "wasSuspended", "shards" }`): an exact client's
writes are admitted again at once; elsewhere an isolate that had kept the
suspended answer goes on refusing for up to 10 seconds, and a shard the
lifting did not reach (`shards.pending`) refuses the client's writes
until it is handed over again, within about 10 seconds of being
reachable. Both take the
name of a client that exists (404 `not_found` otherwise, and nothing is
stored for the name; not `default` or `admin`). Deleting the client
keeps its suspension, so that its token, which other Workers may accept
for up to two minutes more, stays refused; a client created again under
the name starts free.
`API_TOKEN` (`default`) cannot be suspended: rotate it instead.

What the gate costs a write: nothing for `API_TOKEN`; for a client
without a write budget, no call on the write's way while its isolate
holds an answer (one lookup per client and isolate every 10 seconds),
and one call after the response to record the [activity
log](#activity-log) entry; for an exact client, one call before the
write (which also counts its budget) and one after it. The shards' check
costs no call and no statement.

### Activity log

Each write of a named client (every request but a read, as above) that
was let through leaves an entry in the client's activity log, kept in
the same Durable Object: what an agent that restarted needs to recover
what it already did. `GET /me/activity?cursor=&limit=` (any data token;
MCP tool `my_activity`) answers the caller's own entries, newest first:

```json
{
  "entries": [
    {
      "seq": 42,
      "at": 1767225600000,
      "finishedAt": 1767225600031,
      "route": "/kv",
      "method": "PUT",
      "status": 201,
      "error": null,
      "outcome": "done",
      "requestId": "6f0d...",
      "clientRequestId": "step-7",
      "idempotencyKeyRef": "9b2c64a1d07e3f55",
      "auth": "client-token",
      "tokenId": null,
      "grantId": null,
      "keys": 1,
      "count": 1,
      "lastAt": 1767225600000
    }
  ],
  "cursor": "42",
  "recorded": true
}
```

- An entry has only what the request's route and outcome say: the
  route's fixed name (as in the metrics, never the path), method,
  status and error code, the request id, the caller's own `x-request-id`
  when it sent a well-formed one (so an agent can match its own steps),
  the first 16 hex digits of the SHA-256 of its `Idempotency-Key`, the
  kind of credential, a minted token's or OAuth grant's id, and how many
  keys it named where its route says (1 for `/kv/<key>`; `null`
  otherwise). Never a key, prefix, value, path or account id.
- `outcome: "unknown"` (with `status` and `finishedAt` `null`): the write
  was admitted but its answer was never recorded (the Worker that served
  it stopped first); it may or may not have been applied. Send it again
  with the same `Idempotency-Key`. An entry is never made up: a write
  that was not admitted (refused by the rate limit, read-only mode,
  authentication or the suspension) has none.
- Entries are recorded just after the response is sent, so the newest
  may take a moment to appear. For a client that is not
  [exact](#suspending-a-client), an entry is sent once and dropped if the
  client's object cannot be reached then (the Worker logs `activity
entry not recorded`): its log may miss a write, never invent one.
- Repeats fold: a request with the same route, method, outcome and
  credential (kind, minted token, grant) as the newest entry, and with no
  `Idempotency-Key`, adds one to that entry's `count` and moves its
  `lastAt` instead of adding an entry (`at` stays the first one's, and
  the request ids are the first's). An entry with an `Idempotency-Key`,
  or an unknown outcome, is always its own.
- A change set an operator applied is recorded in its proposer's log
  after the approval, as route `/admin`, method `POST`, `auth` `admin`,
  with how many keys it wrote.
- `limit` is 1 to 100 (default 50); pass the answer's `cursor` back for
  older entries (`null` at the end).
- A client's own token, and a Workers OIDC token bound to it, see every
  entry of the client; a minted token only its own; an OAuth caller only
  its grant's. `API_TOKEN` is not recorded: `{ "entries": [], "cursor":
null, "recorded": false }`.
- The log keeps the newest 10,000 entries of a client, none older than
  30 days. It is kept when the client is deleted (a client created again
  under the name sees it); `GET /admin/clients/<name>/activity` shows it
  to the operator, with the suspension and its reason, for a client
  that exists (404 otherwise: read a client's log before deleting it). Its filters, each
  optional, combine: `token=<token id>` (a minted token's), `grant=<grant
id>` (an OAuth grant's), `route=<route name>` (as an entry shows it,
  such as `/kv` or `/ledger/transfers`), `outcome=ok|failed|unknown`
  (answered below 400, 400 or above, never recorded) and
  `since=<epoch ms>` (entries admitted at or after it); `cursor` and
  `limit` page as above, within the filters.

### Change sets

A change set is a group of key-value writes an agent stages for a person
to look at first. Nothing is written or locked when it is staged. An
operator then approves it, and its writes are applied as **one commit**,
or rejects it. A client whose policy names
`requireChangesets: { "prefixes": [...] }` can write under those
prefixes only this way: a direct write there (`PUT` or `DELETE /kv/<key>`,
a commit, an undo, or their MCP tools) answers 403 `changeset_required`.
Any client may stage a change set for any key it may write.

| Request                | Success | Notes                                                     |
| ---------------------- | ------- | --------------------------------------------------------- |
| `POST /changesets`     | 201     | `{ "writes", "ttlSeconds"? }`, `Idempotency-Key` required |
| `GET /changesets/<id>` | 200     | where one of the caller's change sets stands              |

`writes` are those of a commit (`{ "key", "value", "ttl"? }` or
`{ "key", "delete": true }`): 1 to 16, each key at most once, each value
text of up to 64 KiB (a large value cannot be staged). `ttlSeconds` is
how long the change set waits for a decision: 60 to 604,800, default
86,400. The answer is the change set:

```json
{
  "id": "cs_12_5f0c...",
  "client": "billing-agent",
  "status": "pending",
  "createdAt": 1767225600000,
  "expiresAt": 1767312000000,
  "decidedAt": null,
  "note": null,
  "diff": [
    {
      "key": "{cust:42}:profile",
      "op": "put",
      "change": "updated",
      "version": 17,
      "current": {
        "size": 48,
        "preview": "{\"plan\":\"basic\",...}",
        "truncated": false
      },
      "proposed": {
        "size": 47,
        "preview": "{\"plan\":\"pro\",...}",
        "truncated": false
      },
      "fields": {
        "changes": [{ "path": "/plan", "op": "changed" }],
        "truncated": false
      }
    }
  ]
}
```

- The `diff` is computed when the change set is staged. For each key it
  gives the version then (`null` if the key was absent), and a preview
  of the value then and of the proposed value: the size in bytes and the
  first 200 characters. A large value gets only `size` and `large: true`.
  `change` is `created`, `updated`, `deleted` or `none` (deleting a key
  that is absent). When an update replaces a JSON object or array with
  one of the same kind, `fields` lists the changed parts by JSON Pointer:
  at most 32 of them, with `truncated` set if there are more.
  `schemaWarnings` lists the value's violations of a candidate schema
  (see [Key schemas](#key-schemas)).
- **Approval** applies every write in one commit. The commit succeeds
  only if every key is still at the version the diff showed, and still
  absent where the diff said absent, and never written since. If any
  key changed, the change set ends `conflicted`, nothing is written, and
  `changed` lists `{ "key", "staged", "now" }` for each key that moved. A
  value written after the change set was staged is therefore never
  overwritten. That includes a key the diff showed absent that was created
  and deleted again before the approval: its shard keeps that key's
  deletion while the change set waits, and the change set conflicts.
  Such a key reads as absent again, so `changed` does not list it (it can
  be empty). If that record is no longer there (the key's slot moved to
  another shard since, or the commit came more than a day after the
  change set's expiry), and the shard has collected older versions since
  the staging, the change set conflicts too: it is not applied on a
  guess. Stage the change set again if you still want the writes. Nor is
  it applied once the credential that proposed it no longer stands (the
  client deleted or created again, the minted token revoked or expired,
  the OAuth grant revoked, the `API_TOKEN` value rotated away): it ends
  `conflicted` with `failure` `forbidden`, naming the cause, and nothing
  is written. One an OAuth grant proposed cannot be approved while
  `oauthEnabled` is off (403 `forbidden`; it stays `pending`, and
  rejecting it still works): turn OAuth on first. One approved just
  before OAuth went off, whose commit is not in yet, ends `conflicted`
  with `failure` `forbidden` too. The writes are
  recorded as the proposing client's (`by` in the
  [change feed](#key-value)), and each time-to-live is counted from the
  commit.
- `status` is one of the following:
  - `pending`: waiting for a decision.
  - `approved`: the commit is running.
  - `applied`: written. `versions` has each key's new version. Rarely,
    for a change set across slots, `failure` is present
    (`transaction_not_prepared`): the commit was decided but not
    confirmed, because the record of some or every part is gone (purged
    before it could be confirmed, or lost to a restored copy rolled back
    to before its prepare). The keys of those parts have a `null`
    version and may not have been written: read them to check. It is not
    sent again. Any change set ends the same way, every version `null`,
    when its commit's outcome could not be learned for 23 hours after
    the approval (a shard, say, that could not be reached): past that
    the shard may have forgotten a commit it applied, and sending it
    again could report as `conflicted` what was written.
  - `conflicted`: nothing written. `failure` is present when the cause
    was something other than a changed key.
  - `rejected` or `expired`: nothing written.

  Approve, reject and expiry can race, but exactly one of them takes
  effect. If an approval arrives at or after `expiresAt`, the change set
  expires instead. If the approval's request is lost after it was
  decided, the coordinator finishes the commit itself. The commit runs at
  most once under its own idempotency key, so it can never be applied
  twice.

- `note` is the operator's note on the decision (for example why it was
  rejected), or `null`.
- `GET /changesets/<id>` answers only the calling client's own change
  sets; any other id is 404. A change set can be read while it waits and
  for a day after it is decided. Poll it, or use the MCP tool
  `changeset_status`.
- Sending the same request again with the same `Idempotency-Key` answers
  the same change set: 200 with `Idempotent-Replayed: true`. A different
  body under that key answers 409 `idempotency_conflict`. A
  [dry run](#dry-runs) checks the request and answers
  `{ "dryRun": true, "outcome": "would_stage", "diff" }` without staging
  anything.
- Like any write, staging is refused for a read-only client and in
  maintenance mode. Each key is checked against the token's scope, and
  each value against its [key schema](#key-schemas). Staging counts as
  one write against a `writesPerHour` budget; the approval does not
  count again. A coordinator holds at most 64 pending change sets, so the
  whole pool holds 4,096. Past that, a new one answers 429
  `rate_limited`.

The operator works through these routes (admin token only; no data
token, minted token or MCP tool reaches them):

- `GET /admin/changesets` lists the change sets that are pending or
  being applied, oldest first.
- `GET /admin/changesets/<id>` shows one with its staged values in full,
  as `writes`.
- `POST /admin/changesets/<id>/approve` and `.../reject` take an
  optional body `{ "note" }` of up to 1,000 characters. They answer
  `{ "decided", "changeset" }`; `decided` is `false` when the change set
  had already been decided or had expired.
- A change set on these routes carries `status`, as on the data routes.
  It also carries `state`, the same value under the field's earlier name:
  deprecated, and removed in a later release.
- An approval is refused in maintenance mode. Before anything is
  decided, it checks the values again against the schemas as they are
  now: a violation answers 422 `schema_violation` and the change set
  stays pending.

### Branches

A branch is a private, copy-on-write copy of a key prefix that an agent
tries changes out in. Writes on the branch change only the branch. A read
on it answers the branch's value for a key the branch wrote, and the
live value (the **base**) for every other key. When the agent is done,
it proposes the branch: what it wrote becomes a
[change set](#change-sets) for an operator to approve, and only that
approval writes the base. Or it discards the branch, and nothing it wrote
is ever seen outside it.

| Request                                    | Success | Notes                                                                 |
| ------------------------------------------ | ------- | --------------------------------------------------------------------- |
| `POST /branches`                           | 201/200 | `{ "prefix", "ttlSeconds"? }`: makes a branch, answers it with its id |
| `GET /branches/<id>?prefix=<p>`            | 200     | the branch and its `diff`                                             |
| `DELETE /branches/<id>?prefix=<p>`         | 200     | `{ "id", "discarded" }`; `false` when it was already gone             |
| `POST /branches/<id>/changeset?prefix=<p>` | 201     | `{ "ttlSeconds"? }`, `Idempotency-Key` required: proposes it          |
| `GET /branches/<id>/kv/<key>`              | 200     | a key through the branch (`HEAD` too)                                 |
| `PUT /branches/<id>/kv/<key>`              | 201/200 | writes the key on the branch                                          |
| `DELETE /branches/<id>/kv/<key>`           | 200     | deletes the key on the branch                                         |
| `GET /branches/<id>/kv?prefix=<p>`         | 200     | a listing through the branch                                          |
| `POST /branches/<id>/batch/get`            | 200     | `{ "keys" }` through the branch                                       |

- **Making one.** `prefix` must be in the token's scope and contain a
  whole `{hash tag}` (as `GET /kv?prefix=` needs), so a branch lives on
  one shard. `ttlSeconds` is how long it lives: 60 to 604,800, default
  86,400. The answer is
  `{ "id": "br_<24 hex>", "prefix", "status": "open", "createdAt", "expiresAt", "keys": 0, "changeset": null }`.
  An `Idempotency-Key` is optional: sent again with the same key,
  prefix and `ttlSeconds`, the request answers the branch it made, as it
  stands (200, `Idempotent-Replayed: true`), rather than making another,
  so a request whose answer was lost can be sent again. The same key on
  another request (another prefix of the same `{hash tag}`, or another
  `ttlSeconds`) is 409 `idempotency_conflict`, and so is the key once
  its branch is discarded or has expired, for a day after its latest
  end: use a new key. Each branch has an id of its own, never reused.
  The key is kept on the prefix's shard, so a prefix of another hash tag
  is not compared with it, and after the slot moved (rare) the same
  request makes a new branch. Without a key, each request makes a branch.
  A branch is its client's: a client deleted and made again under the
  same name does not see the old one's branches or replay its keys.
  Every request on the branch itself (its diff, discard and proposal)
  names its `prefix` again (the query parameter above), so that the
  Worker checks it against the token's scope and routes it before any
  shard is called.
- **Reading and writing it.** The key-value requests on a branch are
  the base's under `/branches/<id>/`: `GET`, `HEAD`, `PUT` and
  `DELETE /branches/<id>/kv/<key>`, `GET /branches/<id>/kv?prefix=` and
  `POST /branches/<id>/batch/get`, for keys under the branch's prefix.
  They answer as on the base, and add `"branch": "<id>"` to a write's or
  a listing's answer. A read says whose value it is: the header
  `X-Stratadb-Branched: true` (or `false` for the base's), and in a
  listing or a batch read, `"branched": true` on the branch's items. A
  listing merges the branch's keys into the base's in key order, without
  the keys the branch deleted; its `next` pages as on the base. A read
  on a branch is never cached (`X-Stratadb-Cache: bypass`,
  `Cache-Control: private, no-store`) and takes no `snapshot`: it reads
  the base as it is now, not as it was when the branch was made. A
  server from before branches answers these paths 404 `not_found` (no
  such route), never as a write or a read of the live keys.
- **Versions.** A branch's versions are its own: its first write of a
  key gets version 1 on the branch, the next 2, and so on, and its ETag
  reads `"b1"`, `"b2"`: never `"1"`, the base's form. A read of a key the
  branch has not written answers the base's ETag. On a branch write,
  `If-Match: "b<n>"` requires the branch's version of a key it wrote,
  `If-Match: "<n>"` the base's version now (below), and
  `If-None-Match: *` that the key does not exist as the branch reads
  it. The base refuses a `"b<n>"` (400). Writes take an
  `Idempotency-Key` as on the base; sending one again answers the same
  write (`Idempotent-Replayed: true`) while it is still that key's
  latest on the branch.
- **The base version, and a rebase.** The branch's first write of a key
  records the base's version at that moment, which the proposal
  requires (below). Writing the key on the branch again keeps it, so a
  base write made since is never replaced unseen. To take a base write
  in, read the key on the base and write it on the branch with
  `If-Match` set to the base's version (`"<n>"`): the write is made only
  if the base is at that version now, and the key is **rebased** on it.
  A key the base did not have is recorded by when the branch read it
  absent: if the base creates it and deletes it again before the
  approval, the key is absent again but has changed all the same, and
  the proposal answers 409 `transaction_conflict` (its `changed` entry
  has `"now": null`). To rebase such a key onto the base as it is now,
  delete it on the branch, then write it with `If-None-Match: *`.
- **Limits.** A branch holds at most 16 keys (what one change set
  holds). A client has at most 8 branches open or being proposed per
  shard, and 64 in all, proposed ones included, until each is
  discarded or expires; there is no limit per shard beyond those of its
  clients. Values are text of up to 64 KiB (a large or binary value
  cannot be staged); `X-Stratadb-Ttl` is kept, and counted from the
  approval. Past a limit, a write or a new branch answers 409
  `branch_full`.
- **What a branch does not cover.** Only the five key-value requests
  above are served under `/branches/<id>/` (any other path there
  answers 404). The header of an earlier design,
  `X-Stratadb-Branch`, answers 400 `invalid_request` on every route,
  and nothing is done. A [dry run](#dry-runs) (`X-Stratadb-Dry-Run`) or
  a fence (`X-Stratadb-Fence`) on a branch answers 400: nothing a branch
  does reaches the base. Branch writes record no change-feed entries,
  and nothing is exported, indexed or pushed.
- **The diff.** `GET /branches/<id>` answers the branch with `diff`: an
  entry per key it wrote, as a change set's diff (`key`, `op`, `change`,
  `version`, `current`, `proposed`, `fields`), against the base now.
  `version` is the base version the key was branched over (or rebased
  on). Where the base has changed since, the entry adds
  `"baseChanged": true` and `now`, the base's version now. `status` is
  `open` (takes writes), `proposing` (a proposal is being made) or
  `proposed`.
- **Proposing.** `POST /branches/<id>/changeset` stages what the branch
  wrote as a change set, with each key required to be still at its
  recorded base version (absent where the branch wrote over nothing). A
  delete of a key the base does not have is left out. It answers the
  change set as `POST /changesets` does, plus `branch` (null when the
  branch was dropped, by a promotion or a restore, while the proposal
  was made: the change set stands). The branch then takes no more
  writes (409 `branch_closed`) and holds no values, only the change
  set's id; follow the change set with `GET /changesets/<id>`. The
  approval writes the base in one commit, as the branch's client, and
  finds any key written on the base since the proposal: the change set
  ends `conflicted` and nothing is written.
- A proposal is refused, and nothing is staged, when a key the branch
  wrote has changed on the base since: 409 `transaction_conflict` with
  `changed`, `{ "key", "branched", "now" }` per key. Also when a value
  breaks its [key schema](#key-schemas) now (422 `schema_violation`),
  or when the branch changes nothing (400). The branch then takes writes
  again: rebase the changed keys (above) and propose again. A refusal
  from the change set's coordinator that stages nothing (the pool full,
  429, say) opens the branch again too. Only when the answer is unknown
  (503 `unavailable`, a dropped connection) or an `idempotency_conflict`
  does the branch stay being proposed: send the same request again (its
  `Idempotency-Key`), which finishes the proposal or answers the same
  change set (200, `Idempotent-Replayed: true`).
- **While it is being proposed** a branch takes no writes, and outlives
  its expiry by an hour, so that a change set the proposal may have
  staged is never lost track of. A discard is refused (409
  `branch_closed`) while the proposal's change set's coordinator holds
  anything proposed from this branch under its `Idempotency-Key` (a
  change set the key staged directly, or from another branch, does not
  count): follow it by sending the proposal again. One the coordinator refused without staging anything
  (an `idempotency_conflict`, say, which would only repeat) can be
  discarded; a proposal of it still under way is then refused (409
  `idempotency_conflict`), and stages nothing.
- **Who sees a branch.** Only the client that made it, and that client's
  minted tokens ([tokens for sub-agents](#guard-rails-for-agents)), each within its own scope: a token
  whose scope does not cover the prefix, or a key, is refused 403
  `forbidden`. Any other client gets 404 `branch_not_found`, as for a
  branch that was discarded or expired.
- **Like any write**, making, writing, proposing and discarding a branch
  is refused for a read-only client, a suspended one and in maintenance,
  and counts against a `writesPerHour` budget. A client whose policy
  names `requireChangesets` may write a branch under those prefixes:
  what it writes reaches the base only through a change set.
- **Lifetime.** An expired branch is deleted by its shard's alarm, as
  is everything written on it. A branch lives on the shard that owns its
  prefix's slot, and moves with it: a slot move or a
  [placement](#tenant-placement) carve carries it whole. It is **not
  backed up**: a promotion or a restore drops it, and a request on it
  then answers 404 `branch_not_found`. A branch is a scratch space for
  minutes or hours; make a new one if it is gone.

### Sagas

A saga is a plan of steps, each a key-value commit or a ledger transfer
with its **compensation**, that the server runs to its end. Either every
step is applied, once, or the steps that were applied are undone, newest
first, by their compensations. An agent hands the plan over once and
follows it, rather than running each step itself and having to undo by
hand when one fails halfway.

A saga is **not atomic**. Each step is one atomic commit or transfer, but
between steps other readers see the first applied and the second not, and
while a saga compensates they see the compensations land one by one. For
writes that must land together, use one
[transaction](#transactions) (a commit across slots is still one
commit); for writes a person must see first, a [change set](#change-sets).
A saga is for work that takes several commits or a commit and a
transfer, where an undo is the honest answer to a failure halfway.

| Request                   | Success | Notes                                                    |
| ------------------------- | ------- | -------------------------------------------------------- |
| `POST /sagas`             | 201     | `{ "steps", "ttlSeconds"? }`, `Idempotency-Key` required |
| `GET /sagas/<id>`         | 200     | where one of the caller's sagas stands                   |
| `GET /sagas?status=`      | 200     | `{ "sagas" }`: the caller's, newest first, 100 at most   |
| `POST /sagas/<id>/cancel` | 200     | stop it going forward; it compensates what it applied    |

`steps` holds 1 to 16 steps, run in their order:

```json
{
  "steps": [
    {
      "kv": {
        "writes": [{ "key": "{order:42}:state", "value": "reserved" }],
        "reads": [{ "key": "{order:42}:cart", "version": 7 }]
      }
    },
    {
      "transfer": {
        "transferId": "order-42-pay",
        "fromAccount": "cust-42",
        "toAccount": "shop",
        "amount": 1250
      },
      "compensation": { "transfer": { "transferId": "order-42-refund" } }
    },
    {
      "kv": {
        "writes": [{ "key": "{order:42}x:receipt", "value": "paid" }],
        "reads": [{ "key": "{order:42}:state", "version": { "step": 0 } }]
      },
      "compensation": "none"
    }
  ],
  "ttlSeconds": 3600
}
```

- A **key-value step** is a commit: `writes` as in
  [`POST /transactions/commit`](#transactions) (at most 16, values text
  of up to 64 KiB), and optional `reads`, conditions that each key is at
  a version when the step runs (`null`: absent). A condition's version
  may be `{ "step": n }`: the version an earlier step `n` wrote to that
  key (**read your step**), so a step can require that nothing has
  touched what the saga wrote before it. A step that names a later step,
  or a key step `n` did not write, is refused at submission. A condition
  that no longer holds when the step runs fails the step for good.
- A **transfer step** is `{ "transferId", "fromAccount", "toAccount",
"amount" }`, as in [`POST /ledger/transfers`](#ledger); the transfer id
  is its idempotency key. One that the client's policy holds for
  [approval](#guard-rails-for-agents) **waits** (`waiting: "approval"`):
  approved, the saga goes on; rejected or expired, the step has failed
  and the saga compensates.
- `compensation` says how a step is undone:
  - `"restore"` (key-value steps only, and their default): the step's
    keys are put back as they were before it (deleted where they were
    absent), as one commit conditioned on each key still being at the
    version the step wrote. If someone wrote a key since, the
    compensation is refused rather than undo their write. A step that
    writes over a large (R2) value cannot be restored and is refused.
  - `{ "kv": { "writes", "reads"? } }` or `{ "transfer": ... }`: an
    explicit action. A compensating transfer needs only its
    `transferId`: the other fields default to the step's reversed
    (`toAccount` pays `amount` back to `fromAccount`). A transfer step
    must name its compensation.
  - `"none"`: the last step only. Once it is applied the saga has
    completed, so nothing would ever undo it.
- `ttlSeconds` (60 to 604,800, default 3,600): when it is reached, a saga
  still going forward is cancelled (`cancel: "expired"`) and compensates.
  A saga started with a [minted token](#guard-rails-for-agents) may not
  outlive the token: a `ttlSeconds` past the token's expiry answers 400
  `invalid_request` (the reason says how long the token has left), since
  the expiry would cancel the saga halfway.
- No other field is accepted. A step on a [branch](#branches) is refused
  (400): a saga writes live keys only.

The answer is the saga, as it stands once the server has run what it
could at once (most sagas end within the request):

```json
{
  "id": "sg_12_5f0c...",
  "client": "billing-agent",
  "status": "completed",
  "position": 3,
  "createdAt": 1767225600000,
  "updatedAt": 1767225600150,
  "expiresAt": 1767229200000,
  "finishedAt": 1767225600150,
  "waiting": null,
  "cancel": null,
  "failure": null,
  "attempts": 0,
  "stuckReason": null,
  "note": null,
  "steps": [
    {
      "index": 0,
      "kind": "kv",
      "state": "done",
      "keys": ["{order:42}:cart", "{order:42}:state"],
      "versions": { "{order:42}:state": 18 },
      "compensation": "restore"
    }
  ]
}
```

- `status`: `running` (going forward), `compensating`, `completed`
  (every step applied), `compensated` (every applied step undone, none of
  the others applied), `stuck` (an operator must act, see below; why in
  `stuckReason`: `failing`, a step in doubt or a compensation that failed
  8 times in a row, or `in_doubt`, a key-value step or compensation whose
  outcome is not known and that is no longer sent again) or `abandoned`
  (an operator gave up on a stuck saga, with a `note`).
- Each step's `state`: `pending`, `running` (sent, its answer not known
  yet), `done`, `failed`, `compensating`, `compensated` or `skipped` (never
  run). `versions` has each key a key-value step wrote (`null` for a
  delete, or, rarely, for a value written across slots whose part's
  record was gone, so its write is not confirmed: read the key to check;
  a later step that reads it as `{ "step": n }` requires it absent, and
  fails rather than act on it); `compensationKeys` the keys its compensation writes (a
  restore's are the step's), `compensationTransfer` a compensating
  transfer; `error` and `compensationError` say why the step, or its
  compensation, failed the last time. Values are never shown.
- `failure`: the step that failed for good and why (`step: null` for a
  cancel); `cancel`: `agent`, `operator`, `expired` or `credential` (see
  below). `waiting`: `approval`, `client_suspended` or `read_only`
  (maintenance mode: no step or compensation is sent until it is off)
  while it waits; a wait counts no attempt.
- **Retries and doubt.** A step whose answer is lost (a network fault, an
  eviction) is in doubt: it is sent again, exactly as before, under its
  own idempotency key, and the shard answers what it did the first time.
  A step is never applied twice and never compensated before its outcome
  is known: while a step is in doubt, a cancel waits, and so does the
  deadline. A shard keeps an idempotency record for a day, so a key-value
  step (or compensation) is sent again only within 23 hours of the moment
  it first left for a shard (one held before that, by maintenance mode or
  a suspension at the client's gate, was never sent: its wait does not
  count, and its first send is not a resend); past that, or if a resend is refused on a version (which may be
  about what an earlier send wrote), the saga is `stuck` with
  `stuckReason: "in_doubt"` and an operator decides. A transfer has no
  such limit: a ledger keeps every transfer id. A step whose keys cannot
  be read yet was not sent: it stays `pending` with the reason in its
  `error`, read again every 30 seconds until the saga's deadline. Other failures are
  retried with backoff (2 seconds, doubling to 5 minutes), by the
  coordinator's alarm, without the agent. So a saga's timeline is: going
  forward until its `ttlSeconds`, then compensating; a key-value step in
  doubt holds it at most 23 hours; a wait for an approval at most the
  approval's time limit; a suspension or maintenance mode as long as they
  last.
- Sending `POST /sagas` again with the same `Idempotency-Key` answers the
  same saga, 200 with `Idempotent-Replayed: true`; a different body
  answers 409 `idempotency_conflict`. A [dry run](#dry-runs) checks the
  plan, the token's scope, the review prefixes and the values' schemas,
  and answers `{ "dryRun": true, "outcome": "would_run", "steps" }`
  (each step's `kind` and `compensation`, and `wouldPendApproval` for a
  transfer the policy would hold), running and recording nothing.
- **Scope.** At submission every key a step or a compensation reads or
  writes must be in the token's scope, each account it debits too, and
  writes must be allowed (a read-only client, maintenance mode). A key
  under a prefix the client's policy sends through review
  (`requireChangesets`) answers 403 `changeset_required`, for a
  compensation as for a step: a saga writes without a reviewer, so such
  writes go through a [change set](#change-sets) instead. While it runs,
  every step and compensation is written as the client (`by` in the
  change feed), through its [gate](#suspending-a-client): each is an
  entry of its [activity log](#activity-log) (routes `/sagas/step` and
  `/sagas/compensate`), and the shards check the client's suspension
  themselves.
- **Revoked and suspended.** Before each step starts, the credential that
  started the saga must still stand: if the client was deleted, the
  minted token revoked (or expired), the OAuth grant revoked, or the
  `API_TOKEN` value that started it retired by a rotation, the saga is
  cancelled (`cancel: "credential"`) and compensates; its
  compensations need only the client. A saga started through an OAuth
  grant takes no step while `oauthEnabled` is off (the step's error is
  `unavailable`, tried again later), and goes on once it is on again, or
  compensates at its deadline. If the client is suspended, the
  saga **pauses** (`waiting: "client_suspended"`), forward or
  compensating, and goes on once the client is resumed.
- **Budgets.** At submission the request counts one write against a
  `writesPerHour` budget, and each further key-value step one more; each
  transfer, and each compensating transfer, reserves its amount against
  `transferMinorPerDay`. What a saga did not use (a compensation that never
  ran, a step never reached) is given back when it ends. A dry run counts
  nothing.
- **Limits.** 16 steps; 16 sagas not yet ended per client (counting
  stuck ones; a 17th answers 429 `rate_limited`); a body of at most 256
  KiB. An ended saga is kept, and readable, for a day.
- `GET /sagas/<id>` and cancel answer only the calling client's own
  sagas, and only those whose keys and debited accounts, its steps' and
  its compensations', the token may reach; a saga with transfers (or
  compensating transfers) only to a token with ledger read. Any other id
  is 404 `not_found`, as one that does not exist, so a narrower minted
  token learns nothing of a saga it may not see. A cancel writes the
  compensations, so it also needs ledger write when they move money (403
  otherwise), as the token that started
  the saga had. `GET /sagas?status=` lists them, newest first, 100 at
  most, leaving out those the token may not see; `status` is one of the
  states above.
- A cancel answers the saga with `cancelled`: `true` when this call
  cancelled it, `false` when it had ended or was already cancelled. A
  saga still `running` after a cancel is waiting for a step in doubt or
  for an approval to be decided.

The operator works through these routes (admin token only):

- `GET /admin/sagas[?status=]` lists every client's sagas, the stuck ones
  above all, then the newest first, 100 at most; `?status=stuck` lists
  only those waiting for an operator. `GET /admin/sagas/<id>` shows one.
- `POST /admin/sagas/<id>/cancel` cancels a running saga
  (`cancel: "operator"`); it compensates.
- `POST /admin/sagas/<id>/retry` takes a stuck saga back to where it
  stood, its attempts reset, and runs it at once (after the operator
  fixed the cause: resumed the client, approved a transfer, put a key
  back). For `stuckReason: "in_doubt"` a retry tells the saga that the
  step (or compensation) in doubt did **not** land: it is planned again,
  from the keys as they are now, under a new idempotency key. Retry only
  after checking that; if it did land, abandon the saga instead.
  `POST /admin/sagas/<id>/abandon` ends a stuck saga as `abandoned`, leaving its applied steps as they are, for the operator to
  settle by hand. Both take an optional body `{ "note" }` of up to 1,000
  characters and answer `{ "changed", "saga" }`; `changed` is `false`
  when the saga was not stuck (retry, abandon) or not running (cancel).
  The [runbook](runbook.md#stuck-sagas) has the procedure.

### Key schemas

An operator can give a key prefix a JSON Schema. Any value written under
that prefix must then be JSON that matches the schema; otherwise the
write answers 422 `schema_violation`, nothing is written, and
`violations` lists up to 20 problems as
`{ "key", "path", "keyword", "message" }`. The `path` is a JSON Pointer
into the value. The value itself is never quoted, in the answer or in
the logs. A key falls under the longest prefix that has a schema; a key
under no schema is not checked.

| Request        | Success | Notes                                                    |
| -------------- | ------- | -------------------------------------------------------- |
| `GET /schemas` | 200     | `?prefix=` optional: the schemas that apply to your keys |

Each entry of `{ "schemas": [...] }` is
`{ "prefix", "schema", "candidate", "updatedAt", "summary" }`, with
`"candidateSummary"` when it has a candidate. A schema
is listed when its prefix and one of the token's key prefixes overlap,
meaning one starts with the other; a token with every key sees every
schema. With `prefix`, which must be in the token's scope, only the
schemas that bear on keys under it are listed. `summary` restates the
schema in plain lines, one per JSON Pointer, for example
`/name: string; 1 to 64 characters`, so an agent can shape a value
without reading JSON Schema. The same list is available through the MCP
tool `schema_get` and the resource `stratadb://schema/{prefix}`.

- **Where it is enforced.** Every key-value write path is checked before
  any shard is called: `PUT /kv/<key>`, every write of a commit, a
  change set when it is staged and again when it is approved, and a
  [dry run](#dry-runs) of any of these. Deletes are not checked.
- **What a valid value looks like.** It must be UTF-8 JSON text. A
  `PUT` sends it with no `Content-Type`, or with `application/json`, a
  `+json` type or `text/plain`. Lengths are counted in Unicode code
  points.
- **Large values.** A large value (kept in R2) is checked up to 1 MiB.
  A larger value under a schema is refused without being parsed.
- **Undo is exempt.** An undo puts back exactly what was accepted
  before, so it is not checked. The operator's `restore-keys` is not
  checked either.
- **Supported keywords.** `type` (a name or a list of names), `properties`,
  `required`, `additionalProperties` (a boolean or a schema), `items`
  (one schema for every item), `enum`, `const`, `minimum`, `maximum`,
  `exclusiveMinimum`, `exclusiveMaximum`, `minLength`, `maxLength`,
  `pattern`, `minItems` and `maxItems`. The annotations `$schema`,
  `$comment`, `title`, `description`, `default` and `examples` are
  allowed and change nothing. A schema may also be `true` or `false`.
- **Unsupported keywords are refused.** Any other keyword (`$ref`,
  `anyOf`, `format`, ...) is refused when the schema is stored, never
  silently ignored.
- **Patterns.** A `pattern` runs in time linear in the text, and the
  text checked is bounded: a value, or the values of one request
  together, with too much text under patterns is refused with a
  `pattern` violation (send fewer values at once), so a pattern can
  never stall a write. Backreferences, lookaround, named
  groups, `\b` and `\p{...}` are refused when the schema is stored.
- **Size limits.** At most 64 prefixes may have a schema. A schema may be
  at most 16 KiB of JSON, 1,000 nodes, and nested 32 levels below its
  root.

**Candidates (warn mode).** A schema can be tried out before it is
enforced. `PUT /admin/schemas/<prefix>?mode=warn` stores it as the
prefix's `candidate` and keeps any enforced schema in place. Values that
violate the candidate are still written, and the answer reports the
problems:

- a `X-Stratadb-Schema-Warnings` header with the count;
- `schemaWarnings` in the body of a `PUT`, a commit or a dry run;
- `schemaWarnings` on the change set's diff entry.

Once nothing violates the candidate anymore,
`PUT /admin/schemas/<prefix>?mode=enforce` (or no `mode`) stores it as
the enforced schema and clears the candidate. A candidate is matched by
the longest prefix that has a candidate, separately from the enforced
schemas, so trying one under a longer prefix never lifts a shorter
prefix's schema.

The operator's routes (admin token only):

- `GET /admin/schemas` answers `{ "schemas" }`.
- `PUT /admin/schemas/<prefix>[?mode=enforce|warn]` takes the schema as
  its body. The prefix may contain `/`. It answers the stored list.
- `DELETE /admin/schemas/<prefix>` removes both the schema and the
  candidate; `?mode=warn` removes only the candidate. It answers
  `{ "deleted" }`.

Schemas are kept in Workers KV, like the runtime configuration. A change
reaches every location within about a minute and a half. If the schemas
cannot be read and a Worker has no earlier copy, writes are refused
(503 `unavailable`) instead of going through unchecked.

### Search

An agent often knows what it is looking for but not the key it is under.
`POST /search` finds keys by the words in their values, by meaning, or
both, among the keys the token may read. It is off until an operator
indexes a prefix (`PUT /admin/search/<prefix>`, below); a deployment
that indexes nothing behaves as before and spends nothing on it.

```json
POST /search
{ "query": "late delivery refund", "prefix": "tickets/", "mode": "hybrid", "limit": 5 }
```

- `query`: 1 to 1,000 characters. In `text` mode a key matches when its
  value holds any of the words (the last one also as the start of a
  word), with English stemming. A hit is scored from its own text only:
  the number of the query's words it holds, plus the share of its words
  that match (so a short value full of them ranks first). Of each
  prefix's matches on one shard, the first 500 by key are ranked.
- `prefix` (optional): only keys under it. It must lie inside the
  token's key prefixes, as a listing's must (403 otherwise, before
  anything is read); without it, every prefix of the token is searched.
- `mode`: `text` (the default) uses the full-text index each shard
  keeps in its own SQLite database (FTS5), and costs nothing beyond the
  shard's own storage; `semantic` compares meanings, with embeddings
  from Workers AI in a Vectorize index; `hybrid` runs both and fuses
  their rankings by reciprocal rank (k = 60).
- `limit`: 1 to 50, default 10.

It answers the results, best first:

```json
{
  "mode": "hybrid",
  "results": [
    {
      "key": "tickets/812",
      "version": 40,
      "score": 0.0325,
      "snippet": "asked for a **refund** after a **late** **delivery**"
    }
  ],
  "index": { "lagRecords": 0, "rebuilding": 0, "vectorQueue": 0, "shards": 4 }
}
```

`score` is higher for a better match and compares only within one
answer. Nothing about keys outside the token's scope goes into it, nor
into the order or `index`: a key another client writes never changes
your results. `snippet` (text matches) shows the matching words between
`**`, from the returned version; it is left out while the index has not
read that version yet.
Every result is checked, by the shard that owns the key, against the
data as it is at that moment: the key exists, has not expired, is inside
the token's scope, and `version` is its current version, so a result
never names a deleted key or an old version. Read the value with
`GET /kv/<key>` (with `If-Match` on that version to be sure it is the
one found).

The index follows the data from each shard's alarm, about a second
behind; more while an operator has just indexed a prefix and the shards
are reading it whole, or after a promotion, which rebuilds it. `index`
says how far behind it is for the keys you searched: their change records
not read yet (`lagRecords`, up to 10,000 per shard, counted among the
next 20,000 records the shard's index has not read, so a lower bound when
it is further behind),
indexed prefixes overlapping them being rebuilt (`rebuilding`) and their
keys waiting for their vector (`vectorQueue`). A key written a moment ago may not be
found yet; one deleted a moment ago is never returned.

The token's scope bounds the search before it runs: each shard's
full-text query is limited to the token's key ranges in SQL, the vector
query is filtered to them, and every hit is checked again; a token for
`a/` never sees a key under `b/`, even one the index holds. One thing
does depend on other keys: the time a text query takes grows with the
matches the shard's whole index holds, in or out of the scope. A search is
a read: read-only tokens and maintenance mode allow it, it counts as a
read in a client's limits, and the [MCP server](#mcp) offers it as the
`search` tool. It answers 409 `search_unavailable` when no index covers
the prefix (or, for `semantic` and `hybrid`, when no vector index does,
or the deployment has no `AI` and `SEARCH_VECTORS` bindings), and 503
`unavailable` when a shard did not answer: no partial results are
returned as if they were whole.
A prefix an operator has just indexed is searchable at once through the
Worker that served the `PUT /admin/search`, and within 30 seconds
everywhere: a Worker may answer `search_unavailable` for a search the
shards refused less than 30 seconds before without asking them again.

Text is taken from the indexed fields of each value: every string and
number of a JSON value (or the text itself when it is not JSON), or only
the JSON fields the operator named. Values stored in R2 (large values)
are not indexed. The first 2,000 characters are embedded. Each shard
keeps vectors of its own (their ids name the shard), so a slot move or a
promotion embeds the slot's keys again on the shard that takes it, and
the shard that gave it up deletes its own.

The operator's routes (admin token only):

- `GET /admin/search` answers `{ "version", "prefixes", "vectors", "shards" }`:
  the indexed prefixes, whether the deployment has the vector bindings,
  and each shard's progress.
- `PUT /admin/search/<prefix>` indexes a prefix (it may contain `/`).
  Its body says what to index: `{ "text": true }` (the default: the
  whole value), `{ "text": ["title", "body"] }` (JSON fields; dotted
  paths reach nested ones), `{ "embed": true }` or `["summary"]` for
  semantic search, or both. Changing it rebuilds that prefix. Prefixes
  may be nested: a key follows the longest one it is under. At most 64.
- `DELETE /admin/search/<prefix>` stops indexing it and removes its
  entries and their vectors (the index stays on in a shard until they are
  deleted).

Each answers what is stored and how many shards were given it
(`shards`, `synced`, and `pending` for those that did not answer, which
the Directory tries again about a minute later; a slot moves to a shard,
or a promotion puts a copy in service, only once it has them).
[Deploying](deploying.md#enable-search)
says what to create for semantic search.

### Change push

An operator can have every committed change under chosen prefixes sent
to a [Cloudflare Queue](https://developers.cloudflare.com/queues/) of
their own, for agents and services that react to changes instead of
polling. It needs a queue producer binding named `CHANGES_QUEUE`
([Deploying](deploying.md#enable-change-push)) and a prefix enabled
with `PUT /admin/push/<prefix>`; without both, nothing is sent and
nothing is kept for it.

- `GET /admin/push` answers `{ "version", "prefixes", "queue", "shards" }`:
  the pushed prefixes, whether the binding is there, and each shard's
  cursor and backlog.
- `PUT /admin/push/<prefix>` with `{ "values": true }` (the default)
  pushes the prefix's changes with their values; `{ "values": false }`
  only keys and versions. Prefixes may be nested: a key follows the longest
  one it is under. At most 64.
- `DELETE /admin/push/<prefix>` stops it.

Each shard sends its changes from its own alarm, in commit order, about
a second after they commit; a write never waits for the queue. Delivery
is at least once and a queue does not keep order, so every message
carries what a consumer needs to apply it exactly once in effect: the
key's `slot` and `seq` (its version, which only grows). Keep, per key,
the highest `seq` applied (a delete included), and skip any message
whose `seq` is not higher. The messages, described by the JSON Schema
[`push/message-schema.json`](push/message-schema.json):

| `type`       | Fields                                                                                                  | What to do                                                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `change`     | `op` (`put`/`del`), `key`, `slot`, `seq`, `value` or `large` and `size`, `expiresAt`, `writtenAt`, `by` | apply it if `seq` is higher than the key's last                                                                                                                             |
| `gap`        | `fromLsn`, `toLsn`, `slots` (null: any)                                                                 | changes were not sent: read those slots' keys again                                                                                                                         |
| `superseded` | `promotion`, `copy`, `restoredLsn`, `slot`, `maxSeq`                                                    | a promotion put back an earlier state of the slot: from now on ignore its changes with `seq` up to `maxSeq`, and replace what you hold for its keys with what they read now |

Every message also has `v` (the schema version, 1), `shard`, `lsn` (its
place in that shard's log) and `at` (when it was logged; it orders
nothing). A value larger than 32 KiB, or stored in R2, is sent as
`"large": true` and its `size`: read it with `GET /kv/<key>`. `by` is
the client that wrote the change. Every commit is pushed: writes,
transactions, change sets, undos and an operator's restore of keys.
Slot moves send nothing twice (the moved rows were pushed by the shard
that committed them), and expiry is not a change: a consumer applies
`expiresAt` itself.

It is never silent about what it did not send. A queue that keeps
refusing is retried with backoff (15 seconds up to 10 minutes) while the
changes are kept, up to 200,000 records or 256 MiB per shard; past that
the shard skips ahead and sends a `gap` naming the slots it skipped.
A consumer that sees a `gap` reads those slots' keys again
(`GET /kv/<key>`, or a listing by hash tag, [Key-value](#key-value)) and
applies what it reads by `seq` like any change. A `superseded` message
says a promotion put back an earlier state of a slot: the versions this
shard pushed of it after `restoredLsn` are undone. All of them have a
`seq` of at most `maxSeq`, and every later version is above it, so the
consumer ignores from then on any change of the slot whose `seq` is at
most `maxSeq` (an undone version may still be delivered, late or again),
replaces what it holds for the slot's keys with what it reads now,
whatever their `seq`, and goes on applying changes by `seq`. A slot
promoted more than once over its life gets one message each time: keep
the highest `maxSeq` seen for the slot, never a lower one. A key the consumer never
saw can be found again only by a listing, so keys that a consumer must
not miss are best grouped under hash tags.
[`examples/queue-consumer`](../examples/queue-consumer/README.md)
is a consumer that does this.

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
  a binding to a client that does not exist, and records which client
  it is in it (shown as the client's `createdAt`). Deleting the client
  revokes its Worker for good: a client deleted and created again under
  the same name is a new client, even within the same millisecond, and
  is not bound until the binding is saved again without `createdAt`. A
  binding sent back with the `createdAt` that `GET /admin/oidc` gave must
  still name the client as it is.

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
| `GET /kv-changes?prefix=<p>` | 200, a page of changes  | `cursor`, `limit`, `wait`, `by`           |
| `POST /batch/get`            | 200                     | `{ "keys": [...] }`, up to 100, any slots |
| `POST /kv-undo`              | 200                     | **Undo**, below                           |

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
    { "key": "{user:42}:a", "version": 17, "value": "1", "by": "app" },
    { "key": "{user:42}:b", "version": 18, "deleted": true, "by": "agent" },
    {
      "key": "{user:42}:c",
      "version": 19,
      "large": true,
      "size": 70000,
      "by": "agent"
    },
    {
      "key": "{user:42}:d",
      "version": 19,
      "value": "x",
      "expiresAt": 1797000000000,
      "by": "agent"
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

Each change's `by` names the client that made it ([Who wrote
what](#who-wrote-what)); `by=<client>` keeps only that client's.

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

**Undo.** `POST /kv-undo` puts keys back as they were at a point of the
change feed, in one atomic commit. It takes an `Idempotency-Key` (required)
and either a prefix:

```json
{ "cursors": ["1.16.j"], "prefix": "{user:42}:", "by": "agent" }
```

which undoes every key the feed of `prefix` shows changed after the
cursor (only those `by` changed, when given), or keys of any slots, with
a cursor for each of their slots:

```json
{ "cursors": ["1.16.j", "1.2a.k"], "keys": ["{a}:x", "{b}:y"] }
```

The point is a cursor `GET /kv-changes` answered for that slot (taken
before the changes to undo). Each key gets back what a read at the point
saw: a key that did not exist then is deleted, a deleted one comes back,
an overwritten one gets its value (and its time-to-live as it was) as a
new version; a key unchanged since is left alone. It answers

```json
{
  "outcome": "undone",
  "keys": [
    {
      "key": "{user:42}:a",
      "action": "restored",
      "restoredVersion": 17,
      "fromVersion": 21,
      "version": 23
    },
    {
      "key": "{user:42}:b",
      "action": "deleted",
      "restoredVersion": null,
      "fromVersion": 22,
      "version": 23
    }
  ],
  "snapshots": { "42": 23 }
}
```

(`outcome` `nothing_to_undo` with nothing written when every key is as it
was). The undo is one conditional commit (a [transaction](#transactions),
two-phase across slots), conditioned on every key still being at the
version the undo read: if any changed meanwhile, nothing is undone and it
answers 409 `transaction_conflict` with
`"changed": [{ "key", "planned", "now" }]`. A later write, by anyone, is
never overwritten. A retry with the same `Idempotency-Key` (and the same
body) is answered from the first attempt's record, kept a day: the same
keys and versions, `Idempotent-Replayed: true`, whatever was written to
the keys since and however old the cursor is now (a dry run of it
answers `would_replay`). An undo committed by an older release, whose
record keeps no summary, is planned again instead, and answers
`nothing_to_undo` (or `cursor_expired`), writing nothing. The undo is itself a change,
recorded with the client that sent it, and it takes a [dry
run](#dry-runs), which answers the plan.

Its limits: at most 16 keys, the commit's limit; a prefix with more
changed keys answers 400 `invalid_request` with `"changedKeys": [...]`
(up to 200), to undo by `keys` a page at a time. History is kept five
minutes, so a cursor older than that answers 410 `cursor_expired`; for
older mistakes an operator restores keys from a backup
([`/admin/restore-keys`](#backup-and-restore)). A large value comes back
as a copy of its R2 object; when that object is gone the undo answers 400
with `"unrestorableKeys": [...]` (leave those keys out), and a large value
is undone only by an undo of keys of one slot (`"largeKeys"` otherwise).
Ledger entries are never undone: a transfer is reversed by a new
transfer. The token's scope must cover the prefix or every key (403
otherwise, before anything is read); a read-only client and read-only
mode refuse it, but for a dry run.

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

A value of at most 1,024 characters is always sent by the shard with its
version check (`miss`): looking it up in the cache would cost more than
sending it.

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
same without `snapshot`. A multi-slot commit may answer `null` for the
versions of a slot whose part's record is gone: one that took more than
a day to reach one of its shards, whose part was applied long before, or
one whose shard was replaced by a restored copy rolled back to before
its prepare, where the part may never have landed. Its answer then also
carries `"failure": { "code": "transaction_not_prepared", "reason" }`:
the commit was decided, but those keys' writes are not confirmed; read
them to check.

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
| `GET /ledger/transfers/<id>`        | 200                      |

`PUT /ledger/accounts/<id>` takes an optional body `{ "kind": "user" }`
(the default) or `{ "kind": "system" }`, and answers the account,
`{ "accountId", "kind", "balance", "version", "createdBy" }` (`GET` answers
the same; `createdBy` is the client that opened it, null for accounts
opened before it was recorded);
opening an account that exists with another kind is a 409
`account_conflict`. `.../entries` answers
`{ "entries": [{ "version", "transferId", "counterparty", "amount", "balanceAfter", "by" }], "nextAfter" }`:
the account's history oldest first, `amount` signed (negative for a
debit), `by` the client that made the transfer (null before it was
recorded), `limit` 1 to 200 (default 50); send `nextAfter` back as `after`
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

A client whose policy asks for approval of large transfers gets **202**
`{ "status": "pending_approval", "approvalId", "transferId", "expiresAt" }`
for one: held, nothing moved yet. `GET /ledger/transfers/<id>` follows
it ([Guard rails for agents](#guard-rails-for-agents)).

Ledger entries are never undone or edited: a mistaken transfer is
reversed by a new transfer the other way. Opening an account and a
transfer take a [dry run](#dry-runs).

### Leases

A lease is a lock with a **fencing token**, for agents or workers that
must not work on the same thing at once.

| Request                       | Success | Body                    |
| ----------------------------- | ------- | ----------------------- |
| `GET /leases/<name>`          | 200     |                         |
| `POST /leases/<name>/acquire` | 200     | `{ "holder", "ttlMs" }` |
| `POST /leases/<name>/renew`   | 200     | `{ "token", "ttlMs" }`  |
| `POST /leases/<name>/release` | 200     | `{ "token" }`           |

A lease name is a key: the same rules, checked against the token's key
prefixes, and stored in that key's slot. `holder` is an id (like an
`Idempotency-Key`) naming whoever holds it; `ttlMs` is 1,000 to 3,600,000
(an hour; renew for longer).

`acquire` succeeds when the lease is free or its expiry has passed, and
answers `{ "name", "holder", "token", "expiresAt" }`; while another grant
holds it, 409 `lease_held` (the same holder included: one grant at a
time). The `token` is new on every acquire and larger than every token
the lease had before, also across expiry, slot moves, backups, restores
and promotions: it is the slot's next commit sequence, the counter key
versions come from. `renew` moves the expiry to `ttlMs` from now and
`release` ends the lease; both answer 409 `lease_lost` unless the token
still holds it (an expired lease is lost; `release` of an expired lease
still named by its token succeeds). Only the client that acquired a
lease may renew or release it (403 `forbidden` otherwise). `GET` answers `{ "name", "held",
"holder", "token", "expiresAt" }`, the last three null when free.

Every POST takes an optional `Idempotency-Key`: a retry answers the same
grant while it still holds the lease (`Idempotent-Replayed: true`), and
`lease_lost` once it has ended. Expiry is decided by the clock; tokens
never are.

**Fenced writes.** A lease alone cannot stop a holder that paused past its
expiry (a long garbage collection, a lost network) from writing after the
next holder took over. The token can: `PUT /kv/<key>`, `DELETE
/kv/<key>` and `POST /transactions/commit` take a header

    X-Stratadb-Fence: <lease name, percent-encoded>=<token>

and apply the write only while the lease is held, now, with exactly that
token, checked atomically with the write (409 `lease_lost` and nothing
written otherwise). The lease must live in the written keys' slot, so
give it their hash tag: a lease `{job:42}` fences `{job:42}:state` and
`{job:42}:output` (422 `keys_not_colocated` otherwise, for a commit
whose keys span slots, and for keys of one slot on both sides of a
[tenant placement](#tenant-placement)'s prefix). A [dry run](#dry-runs) of a fenced write checks
the fence the same way. The lease name is checked against the token's
key prefixes. A retry of a fenced write that was applied, under its
`Idempotency-Key`, replays its answer even after the lease ended.

A promotion of a restored copy ends every lease of the slots it takes
over (holders acquire again, with new tokens), so no token issued before
it passes a fence after it.

### Work queues

A queue hands each item to one worker at a time, and again only when
that worker's claim lapses.

| Request                                  | Success                 | Body                                      |
| ---------------------------------------- | ----------------------- | ----------------------------------------- |
| `GET /queues/<name>`                     | 200                     |                                           |
| `POST /queues/<name>/items`              | 201, or 200 on a replay | `{ "value", "delayMs"?, "maxAttempts"? }` |
| `POST /queues/<name>/claim`              | 200                     | `{ "max"?, "visibilityTimeoutMs"? }`      |
| `POST /queues/<name>/items/<id>/ack`     | 200                     | `{ "claimToken" }`                        |
| `POST /queues/<name>/items/<id>/release` | 200                     | `{ "claimToken", "delayMs"? }`            |
| `POST /queues/<name>/items/<id>/extend`  | 200                     | `{ "claimToken", "visibilityTimeoutMs" }` |
| `GET /queues/<name>/dead`                | 200, `?after=&limit=`   |                                           |
| `POST /queues/<name>/dead/<id>/requeue`  | 200                     |                                           |
| `DELETE /queues/<name>/dead/<id>`        | 200                     |                                           |

A queue name is a key, as for leases; a queue lives in one slot, so on
one shard: its throughput is that shard's (some hundreds of writes a
second, shared with the slot's other data), and heavy work is spread over
several queue names. A queue holds at most 10,000 items, dead ones
included (409 `queue_full`).

**Enqueue** takes any JSON `value` (up to 65,536 bytes as JSON),
`delayMs` (0 to 86,400,000) and `maxAttempts` (1 to 100, default 5), and
answers `{ "queue", "id" }`. Ids grow in enqueue order and are never
reused; the queue is first in, first out by id, never by clock. With an
`Idempotency-Key` an enqueue happens at most once (for 24 hours): a retry
answers the same id and adds nothing, even after the item was acked.

**Claim** takes `max` (1 to 32, default 1) and `visibilityTimeoutMs`
(1,000 to 43,200,000, default 30,000) and answers `{ "queue", "items":
[{ "id", "value", "attempts", "maxAttempts", "claimToken",
"claimExpiresAt", "enqueuedAt" }] }`, the oldest visible items first (none
when nothing is visible). Each claimed item gets the claim's token and one
more attempt, and is invisible to other claims until `claimExpiresAt`. A
retry under the same `Idempotency-Key` answers the items still claimed
with that token and claims nothing more.

**Ack** deletes the item; **release** makes it visible again after
`delayMs` (answering `{ "dead", "visibleAt" }`); **extend** moves the
claim's timeout (answering `{ "claimExpiresAt" }`). Each answers 409
`claim_lost` unless the item is claimed with that token and its timeout
has not passed: a worker whose claim lapsed, and whose item another
worker then claimed under a new token, can no longer ack, release or
extend it. Only the client that claimed it may (403 `forbidden` for
another client's token: tokens are sequence numbers, not secrets). An
item is therefore acked at most once; it is delivered at least once, so
make the work idempotent.

An item claimed `maxAttempts` times and not acked (its last claim lapsed,
or it was released) is **dead**: never claimed again. `GET .../dead`
lists dead items oldest first (`{ "items": [{ "id", "value", "attempts",
"maxAttempts", "enqueuedAt" }], "next" }`, `limit` 1 to 100, default 50;
send `next` back as `after`); `requeue` makes one visible again with no
attempts (`{ "requeued" }`, false when it is not dead), and `DELETE`
deletes one (`{ "deleted" }`, false when missing or not dead). `GET
/queues/<name>` answers `{ "queue", "ready", "delayed", "claimed",
"dead", "total", "oldestReadyEnqueuedAt" }`.

Leases and queue items travel with their slot when it moves, are in the
shard's change log and backups, and are restored with it; they are not
in the [export](deploying.md) to a pipeline stream. Neither takes an
alarm: expiry and visibility are worked out when they are read.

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

Of the caller's headers, a tool's request is given only its token: the
`/mcp` request's own `x-request-id` and `traceparent` are logged on its
`request` line, and its tool calls' and resource reads' lines carry the
same `requestId` and `traceId`, so one trace id finds them all.

| Tool                    | Route                                    | Read-only | Destructive | Idempotent |
| ----------------------- | ---------------------------------------- | --------- | ----------- | ---------- |
| `kv_get`                | `GET /kv/<key>`                          | yes       | no          | yes        |
| `kv_put`                | `PUT /kv/<key>`                          | no        | yes         | yes        |
| `kv_delete`             | `DELETE /kv/<key>`                       | no        | yes         | yes        |
| `kv_list`               | `GET /kv?prefix=`                        | yes       | no          | yes        |
| `kv_batch_get`          | `POST /batch/get`                        | yes       | no          | yes        |
| `kv_changes`            | `GET /kv-changes?prefix=`                | yes       | no          | yes        |
| `transaction_read`      | `POST /transactions/read`                | yes       | no          | yes        |
| `transaction_commit`    | `POST /transactions/commit`              | no        | yes         | no         |
| `ledger_create_account` | `PUT /ledger/accounts/<id>`              | no        | no          | yes        |
| `ledger_get_account`    | `GET /ledger/accounts/<id>`              | yes       | no          | yes        |
| `ledger_list_entries`   | `GET /ledger/accounts/<id>/entries`      | yes       | no          | yes        |
| `ledger_transfer`       | `POST /ledger/transfers`                 | no        | yes         | yes        |
| `transfer_status`       | `GET /ledger/transfers/<id>`             | yes       | no          | yes        |
| `token_mint`            | `POST /tokens`                           | no        | no          | no         |
| `token_list`            | `GET /tokens`                            | yes       | no          | yes        |
| `token_revoke`          | `DELETE /tokens/<id>`                    | no        | yes         | yes        |
| `lease_acquire`         | `POST /leases/<name>/acquire`            | no        | no          | no         |
| `lease_renew`           | `POST /leases/<name>/renew`              | no        | no          | yes        |
| `lease_release`         | `POST /leases/<name>/release`            | no        | yes         | no         |
| `lease_get`             | `GET /leases/<name>`                     | yes       | no          | yes        |
| `queue_enqueue`         | `POST /queues/<name>/items`              | no        | no          | no         |
| `queue_claim`           | `POST /queues/<name>/claim`              | no        | no          | no         |
| `queue_ack`             | `POST /queues/<name>/items/<id>/ack`     | no        | yes         | no         |
| `queue_release`         | `POST /queues/<name>/items/<id>/release` | no        | no          | no         |
| `queue_extend`          | `POST /queues/<name>/items/<id>/extend`  | no        | no          | yes        |
| `queue_stats`           | `GET /queues/<name>`                     | yes       | no          | yes        |
| `queue_dead`            | `GET /queues/<name>/dead`                | yes       | no          | yes        |
| `kv_undo`               | `POST /kv-undo`                          | no        | yes         | yes        |
| `my_activity`           | `GET /me/activity`                       | yes       | no          | yes        |
| `changeset_propose`     | `POST /changesets`                       | no        | no          | yes        |
| `changeset_status`      | `GET /changesets/<id>`                   | yes       | no          | yes        |
| `branch_create`         | `POST /branches`                         | no        | no          | no         |
| `branch_diff`           | `GET /branches/<id>?prefix=`             | yes       | no          | yes        |
| `branch_propose`        | `POST /branches/<id>/changeset?prefix=`  | no        | no          | yes        |
| `branch_discard`        | `DELETE /branches/<id>?prefix=`          | no        | yes         | yes        |
| `saga_start`            | `POST /sagas`                            | no        | yes         | yes        |
| `saga_status`           | `GET /sagas/<id>`                        | yes       | no          | yes        |
| `saga_list`             | `GET /sagas?status=`                     | yes       | no          | yes        |
| `saga_cancel`           | `POST /sagas/<id>/cancel`                | no        | yes         | yes        |
| `schema_get`            | `GET /schemas?prefix=`                   | yes       | no          | yes        |
| `search`                | `POST /search`                           | yes       | no          | yes        |
| `whoami`                | `GET /whoami`                            | yes       | no          | yes        |

`tools/list` gives each tool's arguments as a JSON Schema (snake_case:
`if_version`, `if_absent`, `ttl`, `idempotency_key`, `account_id`,
`transfer_id`, ...). Arguments that do not match it answer a tool error
`invalid_request` naming the argument, before any request is made.

- **Idempotency.** `kv_put`, `kv_delete`, `transaction_commit`,
  `kv_undo` and the lease and queue write tools take an optional
  `idempotency_key`; without one, a key is generated for the
  call (`mcp-<uuid>`). Either way the result, and an error result, carry
  it as `idempotencyKey`: after an unknown outcome, call again with it.
  `ledger_transfer` requires its `transfer_id`, which is the transfer's
  idempotency key, as on the route.
- **Branches.** `kv_get`, `kv_put`, `kv_delete`, `kv_list` and
  `kv_batch_get` take `branch`, a [branch](#branches)'s id: they then
  read and write that branch, under `/branches/<id>/`. `kv_get` on a
  branch answers `branched`. On a branch, `if_version` is the branch's
  own version of the key (`"b<n>"`), and `if_base_version` (branch only)
  the base's version now, which rebases the key. `branch_propose` takes
  an optional `idempotency_key`, as the write tools do.
- **Fences.** `kv_put`, `kv_delete` and `transaction_commit` take an
  optional `fence: { lease, token }`, sent as `X-Stratadb-Fence` (see
  [Leases](#leases)).
- **Dry runs.** Every key-value and ledger write tool (not the lease and
  queue tools, whose routes have no dry run) takes `dry_run: true`, which sends the
  [dry-run header](#dry-runs): the result is the route's dry-run answer
  (`dryRun: true`, `outcome`) and nothing is written. A read-only token
  may dry-run.
- **Attribution and undo.** `kv_changes` takes `by` (a client name);
  `kv_undo` takes `cursors` and `prefix` (with `by`) or `keys`, and an
  `idempotency_key` like the other writes.
- **Results.** A tool's result has the route's JSON answer as
  `structuredContent` and as JSON text in `content`, with what the route
  says in headers added: `replayed`, a read's `version`, `snapshot` and
  `expiresAt`, an account's `created`. `kv_get` answers `found: false`
  for a missing key, returns values up to 1 MiB (larger ones are
  described, not returned) and binary values in base64. `ledger_transfer`
  adds `status`: `committed`, or `pending_approval` with the `approvalId`
  and `expiresAt` when the transfer waits for an operator.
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
| `stratadb://me/activity`                          | `GET /me/activity` (the newest page)    |
| `stratadb://kv/{key}`                             | `GET /kv/<key>`                         |
| `stratadb://kv-list/{prefix}`                     | `GET /kv?prefix=` (100 keys, no values) |
| `stratadb://schema/{prefix}`                      | `GET /schemas?prefix=`                  |
| `stratadb://ledger/accounts/{account_id}`         | `GET /ledger/accounts/<id>`             |
| `stratadb://ledger/accounts/{account_id}/entries` | `GET /ledger/accounts/<id>/entries`     |

The key, prefix or account id is percent-encoded in the URI, as
`resources/templates/list` gives the templates. A value comes as `text`
when its content type is text, else base64 as `blob`; one over 1 MiB is
described in a small JSON text (`omitted`, `size`) instead. `resources/list`
lists `stratadb://whoami`, `stratadb://me/activity` and one `kv-list` resource per key prefix of the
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
`whoami` tool) shows `auth: "oauth"`. The client's
[guard rails](#guard-rails-for-agents) apply unchanged, as they stand at
each request: its approval threshold (a large `ledger_transfer` answers
`pending_approval`) and its budget (every write counts, reads do not),
and its changes are recorded under its name. A grant keeps no policy of
its own, so consent can narrow the scope but never loosen a guard rail.
An OAuth token never mints, lists or revokes child tokens (`token_mint`
and the other token tools answer `forbidden`), whatever the client's
`delegation`; and a minted `sdbt_` token, like an OAuth or OIDC token,
is refused on the consent page.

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
  An access token (`sdbo_<client>_...`) lives an hour; a refresh token
  (`sdbr_<client>_...`) 30 days and is rotated at each use: presenting a
  used one revokes the whole grant. Errors are RFC 6749's JSON
  (`invalid_grant`, `invalid_client`, `invalid_request`,
  `unsupported_grant_type`, `invalid_target`) with status 400. Only
  SHA-256 digests of codes and tokens are stored, in the Durable Object
  of the client whose token authorized them (whose name each code and
  token carries).
- **Exact.** Each code is redeemed exactly once and each refresh token
  rotates exactly once, even when two requests race: the second answers
  `invalid_grant` and revokes the grant (one of its holders is not the
  application). An access token is checked against its grant in the
  client's Durable Object; each Worker isolate keeps a positive answer
  for up to 10 seconds.
- **Revocation**: deleting the client whose token authorized a grant
  revokes it (`DELETE /admin/clients/<name>`), as do a POST to
  `/oauth/revoke` (`token` and `client_id`), `DELETE /admin/oauth/grants/<client>` (every
  grant that client's token made) and `DELETE /admin/oauth/grants/<client>/<grant>`.
  `GET /admin/oauth/grants?client=<name>` lists a client's grants;
  without `client` it lists every client's, 50 clients that hold a grant
  per page (pass the answer's `cursor` back for the next; `null` at the
  end), reading only clients that hold one. Each grant has: client,
  grant id, the application's id and name, when, read-only and ledger
  access, and `lastUsedAt` (when one of its access tokens was last used,
  to the minute; `null` if never), never a token: the connectors an
  agent's client has live, to revoke the ones no longer wanted. A
  revocation, or deleting the client, is seen at once by the Worker
  isolate that made it and within 10 seconds by every other (the grants
  and tokens are in the client's Durable Object; an isolate keeps a
  token's positive answer that long, never a refusal). [Suspending](#suspending-a-client) the client
  refuses its OAuth callers' requests too (but `initialize` and
  `tools/list`), without revoking anything. Turning `oauthEnabled` off refuses
  every OAuth token at once (within the configuration's 90 seconds), and
  revokes nothing: turned on again, every grant not revoked works again,
  so to end a grant for good revoke it. A
  grant made with `API_TOKEN` (client `default`) is revoked only from
  `/admin`; rotating `API_TOKEN` does not revoke it,
  so the rotation ([deploying](deploying.md#tokens)) ends with
  `DELETE /admin/oauth/grants/default`.
- **Tokens from before 0.next.** Codes and tokens issued before the
  records moved into the Durable Objects (without the client's name in
  them) stay valid until they expire, checked in Workers KV as before (so
  without the exactness above, and with a revocation of one taking up to
  about two minutes); a refresh token of that kind is exchanged once for
  tokens of the new kind, and its grant moves.

### Operations

| Request                                   | Success | Notes                                                                                                                                 |
| ----------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/shard-map`                    | 200     | the authoritative map and moves in progress                                                                                           |
| `POST /admin/rebalance`                   | 202     | body `{ "shardCount": n }`, 1 to 64                                                                                                   |
| `DELETE /admin/rebalance`                 | 202     | abort the moves that have not committed                                                                                               |
| `POST /admin/restore-keys`                | 200     | `{ "from", "keys" or "prefix" }`: put keys back from a copy                                                                           |
| `POST /admin/cluster-restore`             | 200     | `{ "suffix", "time" }`: restore every shard, consistently                                                                             |
| `POST /admin/cluster-restore/promote`     | 200     | `{ "suffix" }`: put those copies into service at once                                                                                 |
| `DELETE /admin/cluster-restore?suffix=`   | 200     | delete those copies                                                                                                                   |
| `GET /admin/audit`                        | 200     | invariant check; `?deep=true` checks transfers                                                                                        |
| `GET /admin/config`                       | 200     | the runtime configuration in use                                                                                                      |
| `PUT /admin/config`                       | 200     | replace the runtime configuration                                                                                                     |
| `PATCH /admin/config`                     | 200     | change only the settings named, on the stored configuration; 503 `unavailable` if it cannot be read, `misconfigured` if it is invalid |
| `GET /admin/orphan-sweep`                 | 200     | where the sweep of unreferenced large-value objects stands                                                                            |
| `POST /admin/orphan-sweep`                | 200     | run that sweep now for a bounded time; answers what it did                                                                            |
| `GET /admin/clients`                      | 200     | named API clients (never their tokens)                                                                                                |
| `POST /admin/clients`                     | 201     | create a client; answers its token, once                                                                                              |
| `GET /admin/clients/<name>`               | 200     | one client: `{ client, suspension, budget, tokens }` ([below](#operator-console))                                                     |
| `DELETE /admin/clients/<name>`            | 204     | revoke a client's token, the tokens it minted, its OAuth grants                                                                       |
| `POST /admin/clients/<name>/suspend`      | 200     | [stop the client](#suspending-a-client): `{ "reason"?, "scope"?, "until"? \| "forSeconds"? }`                                         |
| `POST /admin/clients/<name>/resume`       | 200     | lift the suspension                                                                                                                   |
| `GET /admin/clients/<name>/activity`      | 200     | its [activity log](#activity-log) and suspension                                                                                      |
| `GET /admin/approvals`                    | 200     | `{ "approvals" }`: transfers waiting for approval                                                                                     |
| `POST /admin/approvals/<id>/approve`      | 200     | let one commit, exactly once                                                                                                          |
| `POST /admin/approvals/<id>/reject`       | 200     | abort it: its money released, nothing moved                                                                                           |
| `GET /admin/changesets`                   | 200     | `{ "changesets" }`: [change sets](#change-sets) under review                                                                          |
| `GET /admin/changesets/<id>`              | 200     | one, with its staged values                                                                                                           |
| `POST /admin/changesets/<id>/approve`     | 200     | `{ "note"? }`: apply its writes as one commit                                                                                         |
| `POST /admin/changesets/<id>/reject`      | 200     | `{ "note"? }`: drop it; nothing is written                                                                                            |
| `GET /admin/sagas?status=`                | 200     | `{ "sagas" }`: every client's [sagas](#sagas); `?status=stuck` for those to act on                                                    |
| `GET /admin/sagas/<id>`                   | 200     | one saga                                                                                                                              |
| `POST /admin/sagas/<id>/cancel`           | 200     | `{ "note"? }`: stop it going forward; it compensates                                                                                  |
| `POST /admin/sagas/<id>/retry`            | 200     | `{ "note"? }`: take a stuck saga back to where it stood, and run it                                                                   |
| `POST /admin/sagas/<id>/abandon`          | 200     | `{ "note"? }`: end a stuck saga as `abandoned`; its applied steps stay                                                                |
| `GET /admin/schemas`                      | 200     | `{ "schemas" }`: the [key schemas](#key-schemas)                                                                                      |
| `PUT /admin/schemas/<prefix>`             | 200     | store a prefix's schema; `?mode=warn` as its candidate                                                                                |
| `DELETE /admin/schemas/<prefix>`          | 200     | remove it; `?mode=warn` only the candidate                                                                                            |
| `GET /admin/oidc`                         | 200     | `{ "oidc" }`: the Workers OIDC settings, or `null`                                                                                    |
| `PUT /admin/oidc`                         | 200     | replace them: issuer, audience, keys, subject bindings                                                                                |
| `DELETE /admin/oidc`                      | 204     | turn Workers OIDC tokens off                                                                                                          |
| `GET /admin/oauth/grants?client=&cursor=` | 200     | `{ "grants", "cursor" }`: [OAuth grants](#oauth-for-mcp), never tokens                                                                |
| `GET /admin/search`                       | 200     | the [search](#search) prefixes and each shard's progress                                                                              |
| `PUT /admin/search/<prefix>`              | 200     | index a prefix: `{ "text"?, "embed"? }`                                                                                               |
| `DELETE /admin/search/<prefix>`           | 200     | stop indexing it                                                                                                                      |
| `GET /admin/push`                         | 200     | the [pushed](#change-push) prefixes, each shard's backlog                                                                             |
| `PUT /admin/push/<prefix>`                | 200     | push a prefix's changes: `{ "values"? }`                                                                                              |
| `DELETE /admin/push/<prefix>`             | 200     | stop pushing it                                                                                                                       |
| `DELETE /admin/oauth/grants/<client>`     | 200     | `{ "revoked" }`: revoke every OAuth grant of a client                                                                                 |
| `DELETE /admin/oauth/grants/<c>/<id>`     | 200     | revoke one OAuth grant                                                                                                                |
| `GET /admin/placements`                   | 200     | `{ "placements" }`: [tenant placements](#tenant-placement) and where each stands                                                      |
| `POST /admin/placements`                  | 201     | `{ "prefix", "shards"? }`: place a prefix on shards of its own (1 to 16; nothing moves yet)                                           |
| `GET /admin/placements/<id>`              | 200     | one placement: its shards, slots placed, moves by state, `state`                                                                      |
| `DELETE /admin/placements/<id>`           | 200     | forget a placement none of whose keys have moved                                                                                      |
| `POST /admin/placements/<id>/migrate`     | 202     | move its keys to its shards, slot by slot, online                                                                                     |
| `DELETE /admin/placements/<id>/migrate`   | 202     | abort that migration: moves that have not committed are undone                                                                        |
| `GET /admin/console`                      | 200     | the [operator console](#operator-console)'s page, only where it is turned on                                                          |

#### Operator console

`GET /admin/console` serves a web page over these routes, for an
operator in a browser ([runbook](runbook.md#operator-console)), only when
the deployment sets `ADMIN_CONSOLE` to `on`; otherwise the path answers
as any unknown one (401 without a token, 404 with the admin token). The
page takes no token and is rate limited per address; it is HTML with
`Content-Security-Policy: default-src 'none'; script-src '<sha256>';
style-src '<sha256>'; connect-src 'self'; frame-ancestors 'none';
base-uri 'none'; form-action 'none'; require-trusted-types-for 'script';
trusted-types 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy:
no-referrer`, `Cache-Control: no-store`, `Cross-Origin-Opener-Policy:
same-origin` and `X-Content-Type-Options: nosniff`, and no CORS header.
Everything it shows and does is a request to the routes above, with the
admin token the operator pastes in. Read-only mode is set with `PATCH
/admin/config` `{ "readOnly": … }`.

`PATCH /admin/config` takes an object of some settings of the runtime
configuration (at least one; any other field is 400 `invalid_request`)
and stores the configuration as KV holds it now with those changed,
validated as PUT validates it; it answers the configuration stored. It
reads KV directly, not the isolate's cached copy or the defaults, so the
settings not named are written back as KV shows them at that location,
possibly up to about 60 seconds old (KV's edge cache): after a change
made elsewhere, wait about a minute or re-read with GET before patching.
It fails closed: if KV cannot be read it answers 503 `unavailable`
(retryable), and if the stored value is not JSON or does not validate,
503 `misconfigured` (not retryable: replace it whole with PUT); either
way it writes nothing (nothing stored at all counts as the defaults).

`GET /admin/clients/<name>` answers one client, for the console's
Clients view and for scripts:

```json
{
  "client": {
    "name": "billing-agent",
    "createdAt": 1767225600000,
    "scope": {},
    "policy": {}
  },
  "suspension": {
    "since": 1767225600000,
    "until": null,
    "scope": "writes",
    "reason": "runaway loop"
  },
  "budget": {
    "write": {
      "limit": 100,
      "used": 97,
      "remaining": 3,
      "resetAt": 1767229200000
    }
  },
  "tokens": [
    {
      "id": "0123456789abcdef",
      "label": "worker 1",
      "createdAt": 1767225600000,
      "expiresAt": 1767229200000,
      "scope": {},
      "budget": null,
      "usage": null
    }
  ]
}
```

`client` is as `GET /admin/clients` lists it; `suspension` is null when
it is not suspended (with the reason, as `.../activity` shows it);
`budget` is where its budget stands per kind (null for none, a figure
null when its object could not be read); `tokens` are its live minted
tokens with where each one's own budget stands (`usage`), never a token
or a hash. 404 `not_found` for a name with no client.

#### Tenant placement

A placement keeps the keys under one prefix (a tenant's) on shards of
their own, `placement-<id>-shard-<n>`, which hold no other key: no other
tenant's reads, writes or text searches share a Durable Object with them
(they do hold copies of their slots' unexpired idempotency records, which
name no key: see [architecture](architecture.md#tenant-placement)). Keys
still hash to the same slots; in each slot, the placement's keys are
served by the placement's shard for that slot (`slot % shards`), the
rest of the slot by its owner as before. The prefix is not empty, holds
no `{` or `}` (a hash tag is wholly in or out of a placement), and
neither starts nor is started by another placement's prefix.

`POST /admin/placements` answers the placement (`state: "created"`), and
the same prefix and count again answer it again. `POST
/admin/placements/<id>/migrate` moves its keys online, one slot at a
time, with the fenced steps of a slot move (`state: "migrating"`, then
`"placed"`; `"aborting"` and `"partial"` after an abort). While a slot's
keys move, requests for them may answer 503 `slot_migrating`, as in a
rebalance. A migration is refused (409 `rebalance_in_progress`) while a
rebalance, a promotion or another migration runs, and a rebalance while a
migration runs; a promotion and a cluster restore are refused (409
`promotion_refused`) once any placement holds keys. Removing a placement
whose keys have moved is not supported yet.

What clients see, only once a placement exists, as the Worker's map
knows it: from when it is made, not when its keys move, so that the
answer does not change while they move. Making or removing a placement
publishes the map at once, but a Worker holds its copy for up to five
minutes: until it refreshes, it lets a request across the parts through
(safe: until the first key moves, one shard holds both), and after a
removal it asks the Directory before refusing one, so it never refuses
keys a removed placement no longer splits. A slot is then in two parts, its keys under the placement's
prefix and the rest (`{t}:a` and `tenant/{t}:a`, or two untagged keys
that hash to one slot), each with its own holder and its own commit
sequence.

- Keys of both parts cannot be used together: a transaction (on one
  slot or several), a `POST /transactions/read`, a fenced write and its
  lease, a change set and a `POST /kv-undo` are refused with 422
  `keys_not_colocated`, as keys of different slots are where they must
  share one. Each part alone works as before.
- `snapshots` (of `POST /batch/get` and of commits) names a part under a
  placement `"<slot>@<placement id>"` instead of `"<slot>"`; a slot's
  two parts are never merged into one number. A snapshot, or a change
  feed's cursor, is a point in one part's history: use it only with keys
  of that part. One key's versions keep increasing across the move, so
  `x-stratadb-min-snapshot` works as before.
- `POST /batch/get` reads each part on its own (one snapshot per part).

A text search whose prefix is under a placement asks only that
placement's shards; semantic and hybrid search use the one Vectorize
index of the deployment, as before. The data routes never reach a
placement's settings or its migration. Operators: docs/runbook.md,
"Tenant placement".

`POST /admin/clients` takes `{ "name", "scope"?, "policy"? }` (a name of
1 to 32 lowercase letters, digits and `-`, not `default` or `admin`,
which name the deployment's own tokens; the scope as in
[Per-client tokens and scopes](#per-client-tokens-and-scopes), with
`readOnly` for a client that may only read; the policy as in [Guard
rails for agents](#guard-rails-for-agents)) and answers
`{ "name", "token", "scope", "policy" }`. Its body may be up to 154,588
bytes, room for the largest valid scope and policy however their strings
are escaped. A policy cannot be changed in place, as a scope cannot:
delete the client and create it again.

`GET /admin/approvals` answers `{ "approvals": [...] }`, oldest first,
each as `GET /ledger/transfers/<id>` shows a transfer (with the
`client` that proposed it). `POST /admin/approvals/<id>/approve` and
`.../reject` answer `{ "decided", "transfer" }`: `decided` is `true` when
this call made the decision, `false` when the approval had already been
decided or had expired (an approve after the expiry expires it instead);
`transfer` is where it stands now (`committed` once approved, unless a
shard could not be reached: then the coordinator finishes it). An unknown
approval id is 404.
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
version from before the field (null). A promotion whose sources cannot all
be fenced within 60 seconds (a multi-slot transaction being decided on a
slot, a source out of reach) is abandoned, its sources serving again, and
answers 409 `promotion_refused`; it may be sent again.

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
  route name, status, duration, cache status, the client, the kind of
  credential, the error code, `requestId` and `traceId`;
  the same `requestId` is on the log lines of every Durable Object the
  request changed data in, and a transfer's id is on the coordinator's and
  both shards' lines. Paths are not logged (they contain keys).
- **Tracing.** An incoming W3C `traceparent` is continued: its trace id
  is logged as `traceId` (on the `request` line, and on the `mcp tool
call` and `mcp resource read` lines of an `/mcp` request), never the
  header whole, its parent id or `tracestate`. Without one, or with a
  malformed one, the request gets a trace id of its own. Every response
  carries `x-request-id` and a `traceparent` naming the Worker's own span
  (the trace id, a new span id), never the caller's parent id. stratadb
  records no spans itself: Workers traces are off for its Worker, since
  the platform's spans record request URLs, which hold keys
  (`cloudflare.config.ts`). An AI agent's side is in
  [Tracing your agent](agents.md#tracing-your-agent).
- **Metrics.** One Analytics Engine data point per request (by route, never
  by key, with the client's name, the kind of credential and the error
  code, so each agent can be charted on its own) and per cross-shard
  transfer. Queries are in the [runbook](runbook.md#metrics).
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
exposes these as `StrataError.code`, `.retryable` and `.hint`. A few
errors add fields of their own, named where the route is described (an
undo's `changed`, `changedKeys`, `unrestorableKeys`, `largeKeys`); the
client exposes them as `StrataError.details`.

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

| Code                       | Status | Retry?                      | Meaning                                                                                                                                | `retryable` | `hint`                                                                                                                                      |
| -------------------------- | ------ | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_request`          | 400    | no, fix the request         | malformed input; `reason` says what                                                                                                    | `false`     | Fix the request as the reason says, then send it again.                                                                                     |
| `unauthorized`             | 401    | no                          | missing or wrong token                                                                                                                 | `false`     | Send a valid token as Authorization: Bearer; a revoked or expired one stays refused: ask its operator for a new one.                        |
| `forbidden`                | 403    | no                          | the token's scope does not allow this key or ledger action                                                                             | `false`     | This token's scope does not allow this; GET /whoami lists what it may use.                                                                  |
| `client_suspended`         | 403    | no, ask the operator        | an operator suspended the client; nothing was done                                                                                     | `false`     | Suspended by an operator; this request did nothing (an earlier one with its Idempotency-Key may have). Stop, ask the operator; see /whoami. |
| `changeset_required`       | 403    | no, stage a change set      | the token's policy routes writes under this prefix through review (`requireChangesets`); nothing was written                           | `false`     | Nothing was written: writes under this prefix need review, so stage them as a change set (POST /changesets) and follow it.                  |
| `not_found`                | 404    | no                          | no such key, route, shard or client                                                                                                    | `false`     | Nothing exists there; check the route, or create the resource first.                                                                        |
| `account_not_found`        | 404    | no                          | no such ledger account                                                                                                                 | `false`     | Open the account first (PUT on the account), then send this again.                                                                          |
| `branch_not_found`         | 404    | no, make a new branch       | no such branch of this client: discarded, expired, dropped by a promotion or a restore, or another client's                            | `false`     | The branch is gone (discarded, expired, dropped by a promotion or a restore) or not yours: create a new branch with POST /branches first.   |
| `branch_closed`            | 409    | no                          | the branch is proposed or being proposed and takes no writes, nor a discard once a change set was staged; nothing was done             | `false`     | Nothing was written: the branch is proposed, and an operator must decide its change set (GET /changesets/<id>); write on a new branch.      |
| `branch_full`              | 409    | no, propose or discard one  | a branch holds 16 keys; a client 8 open branches per shard, 64 with proposed ones; nothing was done                                    | `false`     | Nothing was done: a branch holds 16 keys; a client 8 open branches per shard, 64 with proposed ones. Propose or discard a branch first.     |
| `method_not_allowed`       | 405    | no                          | see the `Allow` header                                                                                                                 | `false`     | Use one of the methods the Allow header lists.                                                                                              |
| `account_conflict`         | 409    | no                          | the account exists with a different kind                                                                                               | `false`     | The account exists with another kind; use it as it is or choose another id.                                                                 |
| `idempotency_conflict`     | 409    | no, use a new key           | the key was used before for a different request                                                                                        | `false`     | That Idempotency-Key was used for a different request; send this one under a new key.                                                       |
| `transaction_conflict`     | 409    | yes, after re-reading       | a key changed since it was read; nothing was written                                                                                   | `false`     | Nothing was written: re-read the keys, then commit with their current versions under a new Idempotency-Key.                                 |
| `rebalance_in_progress`    | 409    | later                       | operator: one rebalance at a time                                                                                                      | `true`      | One rebalance runs at a time: retry once the running one has finished.                                                                      |
| `backup_incomplete`        | 409    | no                          | operator: the backup cannot reach that point                                                                                           | `false`     | The backup cannot reach that point; choose an earlier one.                                                                                  |
| `snapshot_in_progress`     | 409    | later                       | operator: a snapshot is already running                                                                                                | `true`      | A snapshot is already running: retry once it has finished.                                                                                  |
| `restore_target_not_empty` | 409    | no                          | operator: restore only into a new shard                                                                                                | `false`     | Restore only into a new, empty shard.                                                                                                       |
| `client_exists`            | 409    | no                          | operator: that client name is taken                                                                                                    | `false`     | That client name is taken: delete the client first or choose another name.                                                                  |
| `promotion_refused`        | 409    | no                          | operator: the copy cannot be put into service; see `reason`                                                                            | `false`     | The copy cannot be put into service as it is: fix what the reason names, or choose another copy.                                            |
| `lease_held`               | 409    | after its `expiresAt`       | another grant holds the lease; nothing was done                                                                                        | `true`      | Another holder has the lease: GET /leases/<name> shows its expiresAt; acquire again after it, or do other work meanwhile.                   |
| `lease_lost`               | 409    | no, acquire again           | the token no longer holds the lease; nothing was done                                                                                  | `false`     | This token no longer holds the lease and nothing was done: stop the work it guarded, then acquire the lease again for a new token.          |
| `claim_lost`               | 409    | no, claim again             | the claim no longer holds the item; nothing was done                                                                                   | `false`     | This claim no longer holds the item and nothing was done: the item may be with another worker; claim again for new work.                    |
| `queue_full`               | 409    | later                       | the queue holds 10,000 items; nothing was added                                                                                        | `true`      | The queue is at its size limit and nothing was added: retry once workers have acked items, or delete dead items.                            |
| `approval_refused`         | 409    | no, ask the operator        | the transfer's approval was rejected or expired; no money moved                                                                        | `false`     | Nothing moved: an operator rejected this transfer or its approval expired; ask the operator, then send it again under a new transfer id.    |
| `search_unavailable`       | 409    | no, see the hint            | no search index covers the prefix (text), or semantic search is not set up (`semantic`, `hybrid`); nothing was searched                | `false`     | Search a prefix an operator indexed, in mode text unless semantic search is set up; or ask the operator to index this one.                  |
| `snapshot_expired`         | 410    | no, read without `snapshot` | that snapshot is older than five minutes                                                                                               | `false`     | Read again without the snapshot, which is older than old versions are kept.                                                                 |
| `cursor_expired`           | 410    | no, read again, new cursor  | the change feed's history after that cursor is gone                                                                                    | `false`     | The history after that cursor is gone: read the keys again, then follow changes from a new cursor.                                          |
| `precondition_failed`      | 412    | after re-reading            | `If-Match` / `If-None-Match` failed; nothing was written                                                                               | `false`     | Nothing was written: re-read the key, then write again with its current ETag.                                                               |
| `payload_too_large`        | 413    | no                          | over a size limit                                                                                                                      | `false`     | Send less: GET /whoami lists the size limits.                                                                                               |
| `insufficient_funds`       | 422    | no                          | a user account would go negative; nothing moved                                                                                        | `false`     | Nothing moved: credit the account first or transfer a smaller amount, under a new transfer id.                                              |
| `balance_limit_exceeded`   | 422    | no                          | a balance would pass 4 x 10^15                                                                                                         | `false`     | Nothing moved: transfer a smaller amount, under a new transfer id.                                                                          |
| `keys_not_colocated`       | 422    | no                          | a transaction read, or a fenced write and its lease, spans slots, or keys of one slot are on both sides of a tenant placement's prefix | `false`     | Use keys of one slot together (a fenced write with its lease): one {hash tag}, all on one side of a tenant placement's prefix.              |
| `schema_violation`         | 422    | no, fix the value           | the value does not match its prefix's JSON Schema; `details.violations` lists where; nothing was written                               | `false`     | Nothing was written: fix the value at the paths in violations to match its JSON Schema (GET /schemas), then send it again.                  |
| `rate_limited`             | 429    | after `Retry-After`         | too many requests; nothing was done                                                                                                    | `true`      | Slow down: retry after the Retry-After header's seconds, a write with the same Idempotency-Key.                                             |
| `budget_exceeded`          | 429    | after `Retry-After`         | the client's spend or write budget is used up; nothing done                                                                            | `true`      | Nothing was done: the budget is used up until its window resets; retry after the Retry-After header's seconds.                              |
| `read_only`                | 503    | after `Retry-After`         | maintenance mode; nothing was written                                                                                                  | `true`      | The deployment is in maintenance mode and nothing was written: retry the write after Retry-After; reads still work.                         |
| `key_locked`               | 503    | after `Retry-After`         | a transaction is applying to that key; nothing was done                                                                                | `true`      | Nothing was done: retry after the Retry-After header's seconds.                                                                             |
| `stale_map`                | 503    | after `Retry-After`         | the slot just moved; nothing was done                                                                                                  | `true`      | Nothing was done: retry after the Retry-After header's seconds.                                                                             |
| `slot_migrating`           | 503    | after `Retry-After`         | the slot is moving; nothing was done                                                                                                   | `true`      | Nothing was done: retry after the Retry-After header's seconds.                                                                             |
| `overloaded`               | 503    | same key, after Retry-After | the shard is too busy; **outcome unknown** for a write                                                                                 | `true`      | The service is busy and the outcome is unknown: retry after Retry-After with the same Idempotency-Key.                                      |
| `transfer_in_progress`     | 503    | same key                    | **outcome unknown** until the transfer finishes (soon)                                                                                 | `true`      | The outcome is unknown until the first attempt finishes: retry after Retry-After with the same Idempotency-Key.                             |
| `unavailable`              | 503    | same key                    | **outcome unknown**: a write may have been applied                                                                                     | `true`      | The outcome is unknown: retry after Retry-After with the same Idempotency-Key.                                                              |
| `misconfigured`            | 503    | after the operator fixes it | the deployment's settings are invalid; nothing was done                                                                                | `false`     | The deployment's settings are invalid and nothing was done; an operator must fix them.                                                      |
| `transaction_not_prepared` | 500    | same key, then report it    | internal: a commit's part was not prepared                                                                                             | `true`      | An internal error with the outcome unknown: back off, retry with the same Idempotency-Key, and report the requestId if it repeats.          |
| `transfer_not_prepared`    | 500    | same key, then report it    | internal: a transfer's leg was not prepared                                                                                            | `true`      | An internal error with the outcome unknown: back off, retry with the same Idempotency-Key, and report the requestId if it repeats.          |
| `slot_state_conflict`      | 500    | no                          | internal: a slot was not in the state a step needed                                                                                    | `false`     | The slot is not in the state this step needs; read the shard map, and report the requestId if a data request sees this.                     |
| `internal`                 | 500    | same key, then report it    | a bug; the log line with the `requestId` says more                                                                                     | `true`      | An internal error with the outcome unknown: back off, retry with the same Idempotency-Key, and report the requestId if it repeats.          |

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
