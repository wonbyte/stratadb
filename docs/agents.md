# AI agents

How to point an AI agent at stratadb, and how an agent should use it. The
[API reference](api.md) has every rule in full; this page links to it
rather than repeating it. Programs and tools can also read the
[OpenAPI 3.1 document](openapi.json) of the data routes.

## Connect

**Over MCP.** `POST /mcp` is a
[Model Context Protocol](https://modelcontextprotocol.io) server
(Streamable HTTP, JSON responses, no session): give the agent's MCP client
the URL and a bearer token. For Claude Code:

```sh
claude mcp add --transport http stratadb https://<your-worker>/mcp \
  --header "Authorization: Bearer <token>"
```

In a generic MCP client's configuration:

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

Its tools (`kv_get`, `kv_put`, `transaction_commit`, `ledger_transfer`,
`whoami` and the rest) are each answered by a data route, with the
caller's token and scope: the same validation, the same errors. The
[MCP section](api.md#mcp) lists them with the route each one calls.

### Add stratadb to claude.ai

A hosted agent, such as a claude.ai custom connector, cannot be given a
header: it connects with OAuth instead. The operator turns OAuth on once
([deploying](deploying.md#oauth-for-mcp-clients)); then:

1. In claude.ai, open **Settings**, then **Connectors**, and add a custom
   connector with the URL `https://<your-worker>/mcp`. Leave the OAuth
   client id and secret empty: claude.ai registers itself.
2. claude.ai opens stratadb's consent page. Check that it names the
   application you just added and sends you back to `claude.ai`; then
   type a stratadb client token made for this purpose
   ([least power](#give-it-the-least-power)), optionally narrowing it
   (read-only, less ledger access, fewer key prefixes), and allow.
3. The connector now has its own token, which acts as that client on
   `/mcp` only, for an hour at a time, refreshed for up to 30 days. It
   never sees the token you typed. Its `whoami` says `auth: "oauth"`.
   The client's guard rails (approvals, budgets) hold it as they hold the
   client, and it cannot mint tokens for sub-agents.

Any MCP client that follows the MCP authorization specification connects
the same way, from the `401` that `/mcp` answers without a token
([OAuth for MCP](api.md#oauth-for-mcp)). To cut it off, delete the client
whose token you typed, or revoke the grant
(`DELETE /admin/oauth/grants/<client>`).

Besides tools, the MCP server offers resources (`stratadb://kv/{key}`,
`stratadb://ledger/accounts/{account_id}`, `stratadb://whoami`,
`stratadb://me/activity`, ...) and
three prompts (`safe_write`, `reconcile_ledger`, `work_queue`):
[MCP resources and prompts](api.md#mcp-resources-and-prompts). There are
no resource subscriptions; follow changes with `kv_changes`.

**Over HTTP.** An agent that makes HTTP requests itself, or code it
writes, can call the routes directly with `Authorization: Bearer <token>`
([API reference](api.md), [OpenAPI](openapi.json)), or use the
[TypeScript client](../client/README.md), which retries safely on its own.

## Give it the least power

An agent gets a token of its own, never `API_TOKEN` and never the admin
token (which MCP and every data route refuse). The operator creates a
client for it with `POST /admin/clients`
([Per-client tokens and scopes](api.md#per-client-tokens-and-scopes)):

```json
{
  "name": "support-agent",
  "scope": {
    "keys": ["{tickets:"],
    "ledger": "read",
    "accounts": ["cust:"],
    "readOnly": true
  }
}
```

- `keys`: the key prefixes it may touch; end each in a separator.
- `ledger` and `accounts`: `"none"` unless it needs the ledger; `"read"`
  to look; `"write"` to open user accounts and move money out of them,
  only under its `accounts` prefixes. `"system"` mints money: never for an agent.
- `readOnly: true` for an agent that only looks: every request that could
  write is refused 403 `forbidden` before it is routed, whatever it
  names, and an MCP write tool answers the same.
- Each client has its own [rate limit](api.md#observability-and-limits)
  budget, so a looping agent exhausts its own, not your application's.
  One MCP tool call counts once.
- To stop every write at once, the operator can put the deployment in
  read-only maintenance mode (`readOnly` in
  [the runtime configuration](runbook.md#runtime-switches)): writes answer
  503 `read_only`, reads keep working.

A scope cannot be changed in place: delete the client and create it again,
which issues a new token.

## Guard rails beyond the scope

A scope says what an agent may touch; a client's `policy` says how much
and with whose say-so ([Guard rails for
agents](api.md#guard-rails-for-agents)):

```json
{
  "name": "treasury-agent",
  "scope": { "ledger": "write", "accounts": ["treasury:"] },
  "policy": {
    "approval": { "transferOverMinor": 100000 },
    "budget": { "transferMinorPerDay": 5000000, "writesPerHour": 2000 },
    "delegation": true,
    "requireChangesets": { "prefixes": ["{config}:"] }
  }
}
```

- **Approvals.** A transfer of more than `transferOverMinor` answers 202
  `status: "pending_approval"`: the money is held, nothing has moved. The
  agent follows it with `GET /ledger/transfers/<id>` (MCP
  `transfer_status`) and never resends it under a new id; an operator
  approves or rejects it (`/admin/approvals`), or it expires (a day by
  default). An agent cannot approve its own transfer: no data token can.
- **Budgets.** Past `transferMinorPerDay` minor units moved out in a UTC
  day, or `writesPerHour` writes in a UTC hour, requests answer 429
  `budget_exceeded` with `Retry-After` until the window resets: wait or
  stop, and tell the user. `GET /whoami` shows what is left.
- **Tokens for sub-agents.** With `delegation`, an agent can mint a
  sub-agent a token of its own (`POST /tokens`, MCP `token_mint`) that is
  narrower (a subset of its scope, its own smaller budget) and short-lived
  (an hour by default, a day at most), and revoke it when the sub-agent
  is done (`DELETE /tokens/<id>`, MCP `token_revoke`). A minted token
  cannot mint.
- **Suspension.** An operator can stop a client without deleting it
  (instantly for a client with a write budget or `exactSuspension`,
  within about 10 seconds otherwise). Its requests then answer 403
  `client_suspended` (not retryable): this request did nothing (for a
  write with an `Idempotency-Key`, an earlier attempt with the same key
  may already have landed). Stop, do not retry, and tell the user. You
  may still let go of what you hold: release a lease, ack or release a
  queue item you claimed, revoke a token you minted; `GET /whoami`
  (which still works) shows `suspended: { since, until, scope }`. With
  `scope: "writes"` reads still work, so you can report what you did;
  with an `until`, it lifts by itself then
  ([Suspending a client](api.md#suspending-a-client)).
- **Change sets.** Under a prefix in `requireChangesets`, a direct write
  answers 403 `changeset_required`. See below.

## Propose changes for review

A change set lets an agent show a person what it wants to change before
anything is written ([Change sets](api.md#change-sets)). Any agent can
use one for a change a person should see first. Under a prefix in its
client's `requireChangesets`, it is the only way to write.

1. Stage the writes with `POST /changesets` (MCP `changeset_propose`).
   Use the same `writes` as a commit, at most 16, plus an
   `Idempotency-Key`. Nothing is written and nothing is locked. The
   answer has an `id`, `status: "pending"`, `expiresAt` and a `diff`. For
   each key, the diff shows its version now, previews of its value now
   and of the proposed value, `change` (`created`, `updated`, `deleted`
   or `none`), and for a JSON object or array the `fields` that change.
   Show that diff to the user if they are watching.
2. Follow the change set with `GET /changesets/<id>` (MCP
   `changeset_status`). Poll slowly; a decision can take hours.
   - `applied`: written as one commit. `versions` has each key's new
     version.
   - `conflicted`: a key changed after you staged, and nothing was
     written. `changed` lists the keys that moved. Re-read them, then
     propose again if the change still makes sense.
   - `rejected` or `expired`: nothing was written. Read the operator's
     `note`; it may say why.
3. Never write around a refusal. Do not split the writes, and do not try
   another route: the commit, the undo and the MCP tools all check the
   same policy.

An agent cannot approve its own change set. No data token can.

## Shape values to their schema

An operator can give a key prefix a JSON Schema
([Key schemas](api.md#key-schemas)). A value written under that prefix
must be JSON that matches it, or the write answers 422
`schema_violation`. Each entry of `violations` gives a JSON Pointer
(`path`) and the `keyword` that failed. Fix the value and send it again.

- **Read the schema before writing.** Call `GET /schemas?prefix=<prefix>`
  (MCP `schema_get`, resource `stratadb://schema/{prefix}`). Each schema
  comes with a `summary` in plain lines, such as
  `/name: string; 1 to 64 characters`.
- **Fix warnings early.** A schema under trial (a `candidate`) refuses
  nothing; instead the answer carries `schemaWarnings` and an
  `X-Stratadb-Schema-Warnings` header. The candidate may be enforced
  soon, so fix those values now.
- **Lengths count characters.** `minLength` and `maxLength` count Unicode
  characters, so an emoji is one.
- **Undo is exempt.** An undo puts back what was there before, even if it
  no longer matches.

## First call: whoami

`GET /whoami` (MCP tool `whoami`) answers what the token may do: its
client name, its scope with every field filled in, the request limits
(key and value sizes, batch and page sizes, the largest transfer),
whether the deployment is read-only, and whether an operator suspended
the client ([Who am I](api.md#who-am-i)). Plan from it instead of
learning from 403s.

## After a restart: what did I do?

An agent that lost its context (a crash, a new session, a handoff to
another agent) can ask what it already did instead of guessing:
`GET /me/activity` (MCP tool `my_activity`, resource
`stratadb://me/activity`, the client's `activity()`) lists its own
recent writes, newest first ([Activity log](api.md#activity-log)). Each
entry has the route's name, the method, the status or error code, the
time, the `x-request-id` you sent and the first 16 hex digits of the
SHA-256 of its `Idempotency-Key`, never keys or values; a minted token
sees only its own entries, an OAuth connection only its own grant's.

- **Match your steps.** Send `x-request-id: <your step id>` with each
  write, and look for it in `clientRequestId`; or compare the
  `idempotencyKeyRef` with the SHA-256 of the key you meant to use.
- **`outcome: "unknown"`** means the write was admitted but its answer
  was never recorded: it may or may not have been applied. Send it again
  with the **same** `Idempotency-Key`, as for any unknown outcome.
- **Not there** usually means it was never let through (no entry is made
  up): send it, with its key, which is safe either way. An entry can be
  lost when the client's object was unreachable just then (for a client
  without a write budget or `exactSuspension`), so the same key is what
  makes sending it again safe, not the log.
- **Repeats fold.** Requests without an `Idempotency-Key` that repeat the
  newest entry (same route, method, outcome and credential) are counted
  in it (`count`, `lastAt`) instead of each getting an entry; their own
  `x-request-id` is then not kept. Send an `Idempotency-Key` with each
  write you need to find again.
- Entries appear just after the response, so wait a moment before
  concluding the newest is missing. The log keeps 10,000 entries and 30
  days.

## Write safely

- **Always send an `Idempotency-Key`** with `PUT` and `DELETE` on
  `/kv/<key>` and with `POST /transactions/commit` (which requires one).
  Over MCP, pass `idempotency_key`, or read back the `idempotencyKey` the
  tool generated from its result. Keys are 1 to 128 characters of
  `A-Z a-z 0-9 _ . : @ -` and must not start with `auto:` or `@`.
- **Outcome unknown: retry with the same key.** After a 503 other than
  `read_only`, `key_locked`, `stale_map`, `slot_migrating` or
  `misconfigured`, after a 500, or with no answer at all, the write may or
  may not have been applied. Send the same request again with the **same**
  `Idempotency-Key` (kept at least 24 hours): it answers the stored result instead
  of writing twice. A new key would apply it a second time.
- **Act on `retryable` and `hint`.** Every error body has
  `{ error, reason, requestId, retryable, hint }`
  ([Errors](api.md#errors)). Branch on `error`. `retryable: true` means
  the same request, sent again after `Retry-After`, can succeed;
  `retryable: false` means something must change first, and `hint` says
  what, in one sentence. Do not parse `reason` or `hint`: their wording
  can change.
- **Conflicts: re-read, then send a new request.**
  `412 precondition_failed` (an `If-Match` / `If-None-Match` that failed) and
  `409 transaction_conflict` mean nothing was written and the data has
  moved on: read again, decide again, and send the new request under a new
  `Idempotency-Key`. `409 idempotency_conflict` means the key was used for
  a different request: use a new one.
- **No lost updates.** Write back with `If-Match: "<version>"` (MCP
  `if_version`) the version you read, or create with `If-None-Match: *`
  (`if_absent`). For several keys, commit a transaction that lists every
  key it read in `reads` ([Transactions](api.md#transactions)).
- **Transfers happen exactly once per transfer id.** The `Idempotency-Key`
  of `POST /ledger/transfers` (MCP `transfer_id`) is the transfer id:
  sending it again returns the stored transfer and moves no money. Use a
  fresh id for each new transfer, never reuse one, and keep it under the
  client's `accounts` prefix. A refused transfer (`insufficient_funds`,
  say) moved nothing and is not remembered ([Ledger](api.md#ledger)).

## Check before you write, undo after

- **Dry-run a write first** when a mistake would be costly: send
  `X-Stratadb-Dry-Run: true` (MCP `dry_run: true`, the client's
  `dryRun: true`). The answer is what the write would do
  (`dryRun: true`, `outcome`: `created`, `updated`, `deleted`, `absent`,
  `committed`, `existed`, `undone` or `would_replay`) or the error it
  would get, and nothing is written. It is a check at that moment, not a
  reservation: send the real write, with the same `Idempotency-Key`, and
  handle its answer as usual. A read-only token may dry-run, so an agent
  that only proposes changes can check them ([Dry runs](api.md#dry-runs)).
- **Every change names who made it.** The change feed's `by`, a ledger
  entry's `by` and an account's `createdBy` are the client of the token
  that wrote it. Follow your own changes with
  `GET /kv-changes?prefix=&cursor=&by=<your client>` (MCP `kv_changes`
  with `by`; `whoami` says your client name)
  ([Who wrote what](api.md#who-wrote-what)).
- **Undo a mistake within five minutes.** Before a batch of writes, take
  the prefix's feed cursor (`kv_changes` without a cursor). To take them
  back, `POST /kv-undo` (MCP `kv_undo`) with that cursor and the prefix,
  and `by` your client name: every key you changed goes back to what it
  was, in one commit, and keys you created are deleted. If someone wrote
  one of those keys since, nothing is undone and the 409
  `transaction_conflict` lists them in `changed`: decide again, never
  overwrite. More than 16 changed keys answer 400 with `changedKeys`:
  undo them with `keys`, a page at a time. Dry-run the undo to see the
  plan first. Past five minutes (410 `cursor_expired`), ask an operator
  to restore from a backup. Ledger transfers are never undone: send a
  transfer back ([Undo](api.md#key-value)).

## Read consistently

- A single `GET /kv/<key>` is never stale unless you ask for it with
  `Cache-Control: max-stale` ([Key-value](api.md#key-value)).
- Several keys at one moment: `POST /transactions/read` (keys under one
  `{hash tag}`), or a listing paged with the first page's `snapshot`.
  Snapshots are kept five minutes; after that, 410 `snapshot_expired`:
  read again without one.
- `POST /batch/get` reads up to 100 keys from any slots, but is not one
  snapshot across slots.
- To follow changes instead of polling, read the change feed
  `GET /kv-changes?prefix=` (MCP `kv_changes`): take a cursor, read the
  data, then ask with the cursor, with `wait` to long-poll. On 410
  `cursor_expired`, read the data again and start from a new cursor.
  If an operator pushes the prefix to a queue
  ([Change push](api.md#change-push)), a consumer of that queue gets
  each change without asking.

## Find keys by what they say

When you know what you are looking for but not its key, search
(`POST /search`, MCP `search`, client `search`): `{ "query": "tidal
energy", "prefix": "notes/", "mode": "text", "limit": 10 }` answers
keys, their current `version`, a `score` (higher is better, within one
answer) and, for text, a `snippet` with the matched words in `**`.

- It works only under prefixes an operator indexed; elsewhere it answers
  409 `search_unavailable`: list or read keys instead, or ask the
  operator. Without a `prefix` it searches everything your token may read
  that is indexed.
- `mode`: `text` (the default) matches words, the last one also as a
  prefix; `semantic` matches meaning and `hybrid` combines both, when
  the deployment has semantic search set up (otherwise
  `search_unavailable`: use `text`).
- Results are only keys your token may read, each checked against the
  data as it is now, so a hit is never a deleted or expired key. Read the
  value with `GET /kv/<key>` (or `kv_get`) before acting on it.
- The index trails writes by about a second: `index.lagRecords` says how
  far. A key written just now may not be found yet; to find your own
  writes at once, read them by key.
- A search is a read: read-only tokens may search, and it counts toward
  your rate limit like any request.

## Coordinating several agents

Agents that share work need to agree on who does what. Two primitives
do that, inside the same scope and limits as keys
([Leases](api.md#leases), [Work queues](api.md#work-queues)).

- **A lease is a lock that expires.** `POST /leases/<name>/acquire`
  (MCP `lease_acquire`) with a `holder` and `ttlMs` either takes it, with
  a new **fencing token**, or answers `409 lease_held` (retryable: try
  again after its `expiresAt`). Renew before it expires
  (`lease_renew`), release when done (`lease_release`). The name is a
  key: put it under your scope, and under the `{hash tag}` of the keys
  it guards.
- **Fence the writes a lease guards.** A holder can pause (a long tool
  call, a lost renewal) and wake up after its lease passed to another
  agent. Send the token with each such write: the header
  `X-Stratadb-Fence: <name>=<token>` on `PUT`/`DELETE /kv/<key>` and
  `POST /transactions/commit` (MCP `fence: { lease, token }` on
  `kv_put`, `kv_delete`, `transaction_commit`). The shard applies the
  write only if that token still holds the lease, in the write's own
  transaction; otherwise `409 lease_lost`, and nothing was written. Tokens
  only grow, so a token from before never passes again. Stop working on
  `lease_lost`: someone else has the work now. A dry run of a fenced
  write checks the fence too; the lease and queue calls themselves have
  no dry run.
- **A work queue hands each item to one claimer at a time.**
  `queue_enqueue` adds an item (any JSON value; with an
  `idempotency_key`, at most once). `queue_claim` takes the oldest ready
  items, hidden from other claimers for `visibility_timeout_ms`, each
  with a `claimToken`. Then `queue_ack` (done: deleted), `queue_release`
  (give it back, optionally after `delay_ms`), or `queue_extend` (more
  time). If you stall past the timeout, the item goes to the next
  claimer, and your ack answers `409 claim_lost`: do not ack or redo
  side effects you cannot undo; make the work itself idempotent, or
  fence it with a lease.
- **Failing items end as dead.** An item claimed `max_attempts` times
  without an ack is dead: `queue_dead` lists them, `queue_stats` counts
  them; requeue or delete one with `POST .../dead/<id>/requeue` or
  `DELETE .../dead/<id>`.
- **Delivery is at least once.** A claim that lapses is handed out
  again, so the same item can be worked on twice; only the ack is at most
  once. Keep `visibility_timeout_ms` above the work's time, and extend
  it for long work.

## Limits

The numbers are in `GET /whoami` `limits`. The ones an agent meets most:
keys of at most 512 bytes; values of at most 65,536 bytes in a
transaction and 25 MiB in a `PUT`; 100 keys in a batch read, 64 in a
transaction read, 16 writes in a commit; a listing or feed page of at most
1,000; 600 requests a minute per client (429 with `Retry-After` beyond).

## What an agent cannot do

No data token, and so no agent, reaches `/admin`: it cannot create or
delete clients, change the configuration, rebalance, back up, restore,
audit, approve a transfer held for approval, decide a change set or set
a key schema. No MCP tool calls an operator route. An agent sees only the keys
and accounts its scope names, and a read-only agent changes nothing.

## For operators

- **Stop an agent** with `POST /admin/clients/<name>/suspend`
  (optionally `{ "reason", "scope": "writes", "forSeconds" }`): its
  requests are refused wherever they come from (its token, tokens it
  minted, OAuth connectors, MCP). For a client with `writesPerHour` or
  `exactSuspension: true` in its policy that is instant, and the call
  waits for its writes in flight (`drained`); for any other it takes
  hold within about 10 seconds, and `effectiveBy` says when the last
  write let through has surely ended. Give an agent that must stop at
  once `exactSuspension: true` when you create it. See what it did with
  `GET /admin/clients/<name>/activity` (filter with `route`, `outcome`,
  `since`), undo with `POST /kv-undo`, then
  `POST /admin/clients/<name>/resume`: the
  [runbook](runbook.md#an-agent-misbehaves) walks through it.
- **Cut an agent off** for good by deleting its client
  (`DELETE /admin/clients/<name>`): its token stops working within about
  two minutes. That also revokes every OAuth grant made with its
  token; `GET /admin/oauth/grants` lists them. To rotate, create a second client, move the agent to it,
  then delete the first ([runbook](runbook.md#tokens)).
- **Let agents search** a prefix with `PUT /admin/search/<prefix>`
  (text search; semantic search needs Workers AI and Vectorize bindings),
  and **push its changes** to a Cloudflare Queue for agents that react
  to them with `PUT /admin/push/<prefix>` and a `CHANGES_QUEUE` binding.
  Both are off, and cost nothing, until you do
  ([Deploying](deploying.md#enable-search),
  [Deploying](deploying.md#enable-change-push),
  [runbook](runbook.md#search-and-change-push)).
- **Hold large transfers for a person** with an approval policy, and cap
  what an agent can spend or write with a budget; decide pending
  approvals as in the [runbook](runbook.md#transfer-approvals).
- **Review an agent's writes before they land.** Give its client
  `requireChangesets` for the prefixes that matter. Then review its
  change sets as described in the
  [runbook](runbook.md#reviewing-change-sets), and leave a `note` that
  the agent will read.
- **Keep values in shape** with [key schemas](runbook.md#key-schemas).
  Try a new schema in warn mode first, then enforce it.
- **Keep tokens out of prompts and logs.** Put the token in the MCP
  client's configuration or an environment variable, never in a prompt,
  a chat or a file the agent can read back and repeat. stratadb itself
  never logs tokens, keys or paths.
- **Give each agent its own client**, so its scope, rate limit, logs and
  metrics (`client` in the request log) are its own, and one can be cut
  off without touching the others.
- **Writes an agent made are ordinary writes**, each recorded with its
  client: `GET /kv-changes?prefix=&by=<client>` shows what one agent
  changed under a prefix (there is no listing across the whole
  deployment; follow each prefix it may write). Within five minutes
  `POST /kv-undo` with `by` puts those keys back, never over a later
  write; after that, restore them from a backup
  ([runbook](runbook.md#putting-back-a-few-keys)). A ledger transfer is
  undone only by a transfer back; its entries name the client.
