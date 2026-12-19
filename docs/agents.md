# AI agents

stratadb is built to be used by AI agents as well as by programs: an
agent connects over [MCP](api.md#mcp) or HTTP with a token of its own,
asks what it may do, checks a write before it makes it, and writes in a
way that is safe to retry, while an operator keeps the means to review,
cap, stop and undo what it does. This page walks through all of it in
the order an agent meets it. The [API reference](api.md) has every rule
in full; programs and tools can read the
[OpenAPI 3.1 document](openapi.json) of the data routes, and
[llms.txt](llms.txt) indexes these pages for an agent to read.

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

## Quickstart: five minutes on your machine

You need Node.js 22.23 or newer and a clone of the repository. Nothing
leaves your machine.

**1. Start stratadb.** In one terminal:

```sh
npm ci
npm run dev   # http://localhost:8787; creates .dev.vars with local tokens
```

`npm run dev` creates `.dev.vars` from `.dev.vars.example` the first
time, with `API_TOKEN=local-dev-token` and
`ADMIN_TOKEN=local-admin-token`; the Worker refuses those example values
on any address but this machine's.

**2. Make a client for the agent, and mint it a narrow token.** In a
second terminal, the operator (you, with the admin token) creates a
client that may use keys under `{demo}:` and mint tokens; the client
then mints a token for the agent that only reaches `{demo}:notes:` and
expires in an hour:

```sh
export URL=http://localhost:8787 ADMIN=local-admin-token
token() { node -pe 'JSON.parse(require("fs").readFileSync(0, "utf8")).token'; }

CLIENT=$(curl -s -X POST "$URL/admin/clients" -H "Authorization: Bearer $ADMIN" \
  -d '{"name":"demo-agent","scope":{"keys":["{demo}:"],"ledger":"none"},"policy":{"delegation":true}}' | token)
export AGENT=$(curl -s -X POST "$URL/tokens" -H "Authorization: Bearer $CLIENT" \
  -d '{"label":"notes","ttlSeconds":3600,"scope":{"keys":["{demo}:notes:"]}}' | token)
curl -s "$URL/whoami" -H "Authorization: Bearer $AGENT"
# {"client":"demo-agent","auth":"delegated-token","scope":{"keys":["{demo}:notes:"],...},...}
```

**3. Connect an MCP client** with that token. For Claude Code:

```sh
claude mcp add --transport http stratadb-local "$URL/mcp" \
  --header "Authorization: Bearer $AGENT"
```

Or list the tools by hand, as any MCP client does:

```sh
curl -s "$URL/mcp" -H "Authorization: Bearer $AGENT" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

**4. Dry-run, write, undo.** Ask the agent to "note `buy milk` under
`{demo}:notes:todo`, dry-run it first, then undo it", and watch it call
`kv_changes`, `kv_put` with `dry_run: true`, `kv_put` and `kv_undo`. The
same over HTTP:

```sh
H="Authorization: Bearer $AGENT"
KEY=$(node -pe 'encodeURIComponent("{demo}:notes:todo")')
# Where the prefix's change feed stands now: the point to undo back to.
CURSOR=$(curl -s "$URL/kv-changes?prefix=%7Bdemo%7D%3Anotes%3A" -H "$H" \
  | node -pe 'JSON.parse(require("fs").readFileSync(0, "utf8")).cursor')

curl -s -X PUT "$URL/kv/$KEY" -H "$H" -H 'X-Stratadb-Dry-Run: true' \
  -H 'Idempotency-Key: note-1' -d 'buy milk'
# {"dryRun":true,"key":"{demo}:notes:todo","outcome":"created",...}: nothing written
curl -s -X PUT "$URL/kv/$KEY" -H "$H" -H 'Idempotency-Key: note-1' -d 'buy milk'
# {"key":"{demo}:notes:todo","outcome":"created","version":...}: the same request
# again answers the same version, Idempotent-Replayed: true
curl -s -X POST "$URL/kv-undo" -H "$H" -H 'Idempotency-Key: undo-1' \
  -d "{\"cursors\":[\"$CURSOR\"],\"prefix\":\"{demo}:notes:\",\"by\":\"demo-agent\"}"
# {"outcome":"undone","keys":[{"key":"{demo}:notes:todo","action":"deleted",...}],...}
curl -s "$URL/me/activity" -H "$H"
# the agent's own writes, newest first: routes and outcomes, never keys
```

**5. Check the whole contract, and watch agents at work.** With
`npm run dev` still running:

```sh
STRATADB_ADMIN_TOKEN=$ADMIN node scripts/agent-conformance.mjs   # PASS or FAIL per step
STRATADB_ADMIN_TOKEN=$ADMIN node scripts/playground.mjs          # a narrated multi-agent demo
```

Both are described [below](#try-it-locally). `curl -X DELETE
"$URL/admin/clients/demo-agent" -H "Authorization: Bearer $ADMIN"`
removes the client and every token it minted.

## 1. Connect

An agent reaches stratadb in one of two ways, each with a bearer token:

- **Over MCP.** `POST /mcp` is a
  [Model Context Protocol](https://modelcontextprotocol.io) server
  (Streamable HTTP, JSON responses, no session). Its tools (`kv_get`,
  `kv_put`, `transaction_commit`, `ledger_transfer`, `whoami` and the
  rest) are each answered by a data route, in the Worker, with the
  caller's token and scope: the same validation, the same errors. The
  [MCP section](api.md#mcp) lists them with the route each one calls.
- **Over HTTP.** An agent that makes HTTP requests itself, or code it
  writes, calls the routes with `Authorization: Bearer <token>`
  ([API reference](api.md), [OpenAPI](openapi.json)), or uses the
  [TypeScript client](../client/README.md), which retries safely on its
  own.

In an MCP client's configuration:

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

### Its own token, with the least power

An agent gets a token of its own, never `API_TOKEN` and never the admin
token (which MCP and every data route refuse with 401). The operator
creates a client for it with `POST /admin/clients`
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

- `keys`: the key prefixes it may touch (1 to 20); end each in a
  separator. Lease and queue names are keys too.
- `ledger` and `accounts`: `"none"` unless it needs the ledger; `"read"`
  to look; `"write"` to open user accounts and move money out of them,
  only under its `accounts` prefixes. `"system"` mints money: never for
  an agent.
- `readOnly: true` for an agent that only looks: every request that could
  write is refused 403 `forbidden` before it is routed, whatever it
  names, and an MCP write tool answers the same. It may still
  [dry-run](#5-check-a-write-before-making-it) a write.
- Each client has its own [rate limit](api.md#observability-and-limits)
  (600 requests a minute), so a looping agent exhausts its own, not your
  application's. One MCP request counts once.
- A scope, and a policy (below), cannot be changed in place: delete the
  client and create it again, which issues a new token.

The token goes in the MCP client's configuration or an environment
variable, never in a prompt, a chat or a file the agent can read back
and repeat. stratadb never logs tokens, keys or paths.

### Add stratadb to claude.ai

A hosted agent, such as a claude.ai custom connector, cannot be given a
header: it connects with OAuth instead. The operator turns OAuth on once
(`oauthEnabled`, [deploying](deploying.md#oauth-for-mcp-clients)); then:

1. In claude.ai, open **Settings**, then **Connectors**, and add a custom
   connector with the URL `https://<your-worker>/mcp`. Leave the OAuth
   client id and secret empty: claude.ai registers itself.
2. claude.ai opens stratadb's consent page. Check that it names the
   application you just added and sends you back to `claude.ai`; then
   type a client token made for this purpose, optionally narrowing it
   (read-only, less ledger access, fewer key prefixes), and allow.
3. The connector now has its own token, which acts as that client on
   `/mcp` only, for an hour at a time, refreshed for up to 30 days. It
   never sees the token you typed. Its `whoami` says `auth: "oauth"`.
   The client's guard rails (approvals, budgets, change sets, suspension)
   hold it as they hold the client, and it cannot mint tokens for
   sub-agents.

Any MCP client that follows the MCP authorization specification connects
the same way, from the `401` that `/mcp` answers without a token
([OAuth for MCP](api.md#oauth-for-mcp)). To cut it off, delete the client
whose token you typed, or revoke the grant
(`DELETE /admin/oauth/grants/<client>`).

Besides tools, the MCP server offers resources (`stratadb://whoami`,
`stratadb://me/activity`, `stratadb://kv/{key}`,
`stratadb://schema/{prefix}`, `stratadb://ledger/accounts/{account_id}`,
...) and three prompts (`safe_write`, `reconcile_ledger`, `work_queue`):
[MCP resources and prompts](api.md#mcp-resources-and-prompts). There
are no resource subscriptions; follow changes with `kv_changes`.

## 2. First call: whoami

`GET /whoami` (MCP tool `whoami`, resource `stratadb://whoami`, the
client's `whoami()`) answers what the token may do
([Who am I](api.md#who-am-i)): its client name and kind of credential
(`api-token`, `client-token`, `delegated-token` for a minted token,
`oidc`, `oauth`), its scope with every field filled in, its client's
policy (approvals, budget, delegation, change sets), where each budget
stands, a minted token's expiry, the request limits, whether the
deployment is read-only, and whether an operator suspended the client.
Plan from it instead of learning from 403s. A suspended client may still
call it.

It also names the server: `serverVersion` (its release, also on
`GET /health` and in the MCP `serverInfo`) and `features`, what it
serves (`search`, `changesets`, `leases`, `queues`, `placements`...).
Check a feature there before you use it: a server without it answers
its routes with 404 `not_found`, which looks like a missing key. Servers
before 0.2.0 list neither. The TypeScript client does this for you
(`server()`, and the error code `unsupported` for a call the server
cannot serve, sent nowhere).

## 3. Read consistently

- A single `GET /kv/<key>` is never stale unless you ask for it with
  `Cache-Control: max-stale` ([Key-value](api.md#key-value)).
- Several keys at one moment: `POST /transactions/read` (keys under one
  `{hash tag}`, at most 64), or a listing paged with the first page's
  `snapshot`. Snapshots are kept five minutes; after that, 410
  `snapshot_expired`: read again without one.
- `POST /batch/get` reads up to 100 keys from any slots, but is not one
  snapshot across slots.
- **If the operator placed a tenant** (a key prefix on shards of its own,
  [Tenant placement](api.md#tenant-placement)), a hash tag's keys under
  that prefix and outside it are held apart: read or write them together
  (one transaction, one read at a snapshot, a fenced write and its lease,
  a change set, an undo) and the answer is 422 `keys_not_colocated`; do
  it once for each side. Their snapshots are counted apart too:
  `snapshots` names such a part `"<slot>@<placement>"` instead of
  `"<slot>"`, and a snapshot or cursor of one side means nothing on the
  other.
- To follow changes instead of polling, read the change feed
  `GET /kv-changes?prefix=` (MCP `kv_changes`): take a cursor, read the
  data, then ask with the cursor, with `wait` to long-poll. On 410
  `cursor_expired`, read the data again and start from a new cursor.
- **Or have changes pushed.** If an operator pushes a prefix to a
  Cloudflare Queue ([Change push](api.md#change-push)), a consumer of
  that queue gets each committed change under it without asking: the
  key, its `slot` and `seq` (its version), the value (or `large` and
  `size` above 32 KiB) and who wrote it (`by`). Delivery is at least
  once and unordered, so keep the highest `seq` applied per key and skip
  anything not higher; a `gap` message means some changes were not sent
  (read those slots' keys again), a `superseded` one that a promotion put
  back an earlier state of a slot. The message schema is
  [`push/message-schema.json`](push/message-schema.json), and
  [`examples/queue-consumer`](../examples/queue-consumer/README.md) is a
  consumer that applies them exactly once in effect.

## 4. Find keys by what they say

When you know what you are looking for but not its key, search
(`POST /search`, MCP `search`, the client's `search()`;
[Search](api.md#search)): `{ "query": "late delivery refund", "prefix":
"tickets/", "mode": "text", "limit": 10 }` answers keys, their current
`version`, a `score` (higher is better, within one answer) and, for a
text match, a `snippet` with the matched words between `**`.

- It works only under prefixes an operator indexed
  (`PUT /admin/search/<prefix>`); elsewhere it answers 409
  `search_unavailable`: list or read keys instead, or ask the operator.
  A `prefix` must lie inside your token's key prefixes (403 otherwise);
  without one, every prefix of your token is searched.
- `mode`: `text` (the default) matches words, the last one also as the
  start of a word, with English stemming, from an index each shard
  keeps in its own SQLite (no other service needed); `semantic` matches
  meaning and `hybrid` combines both, when the deployment has semantic
  search set up (otherwise `search_unavailable`: use `text`). `query` is
  1 to 1,000 characters, `limit` 1 to 50 (default 10).
- Results are only keys your token may read, each checked against the
  data as it is now, so a hit is never a deleted or expired key nor an
  old version. Read the value with `GET /kv/<key>` (or `kv_get`) before
  acting on it, with `If-Match` on the version found to be sure it is
  the same.
- The index trails writes by about a second: `index.lagRecords` says how
  far, and `snippet` is left out while the index has not read the
  version yet. A key written just now may not be found; to find your own
  writes at once, read them by key.
- A search is a read: read-only tokens may search, in maintenance mode
  too, and it counts toward your rate limit like any request.

## 5. Check a write before making it

**Dry runs.** Send `X-Stratadb-Dry-Run: true` (MCP `dry_run: true`, the
client's `dryRun: true`) with any key-value or ledger write: `PUT` and
`DELETE /kv/<key>`, `POST /transactions/commit`,
`PUT /ledger/accounts/<id>`, `POST /ledger/transfers`, `POST /kv-undo`
and `POST /changesets` ([Dry runs](api.md#dry-runs)). The answer is what
the write would do (`dryRun: true`, `outcome`: `created`, `updated`,
`deleted`, `absent`, `committed`, `existed`, `undone`,
`nothing_to_undo`, `would_stage`, `would_pend_approval` or
`would_replay`) or the error it would get, and nothing is written: no
data, no idempotency record, no hold. It is a check at that moment, not
a reservation: send the real write, with the same `Idempotency-Key`, and
handle its answer as usual. A read-only token may dry-run, so an agent
that only proposes changes can check them; a dry run counts against the
rate limit, never against a budget. Lease, queue and `/tokens` routes
have no dry run (the header answers 400 there).

**Schemas.** An operator can give a key prefix a JSON Schema
([Key schemas](api.md#key-schemas)). A value written under that prefix
must be JSON that matches it, or the write answers 422
`schema_violation`, nothing written, with `violations`: each a JSON
Pointer (`path`), the `keyword` that failed and a `message`, never the
value. Fix the value and send it again.

- **Read the schema before writing.** Call `GET /schemas?prefix=<prefix>`
  (MCP `schema_get`, resource `stratadb://schema/{prefix}`). Each schema
  comes with a `summary` in plain lines, such as
  `/name: string; 1 to 64 characters`.
- **Fix warnings early.** A schema under trial (a `candidate`) refuses
  nothing; instead the answer carries `schemaWarnings` and an
  `X-Stratadb-Schema-Warnings` header. The candidate may be enforced
  soon, so fix those values now.
- **Lengths count characters.** `minLength` and `maxLength` count Unicode
  code points, so an emoji is one.
- Deletes are not checked, and an undo puts back what was there before
  even if it no longer matches.

## 6. Write safely

- **Always send an `Idempotency-Key`** with `PUT` and `DELETE` on
  `/kv/<key>` and with `POST /transactions/commit`, `/kv-undo` and
  `/changesets` (which require one). Over MCP, pass `idempotency_key`,
  or read back the `idempotencyKey` the tool generated from its result.
  Keys are 1 to 128 characters of `A-Z a-z 0-9 _ . : @ -` and must not
  start with `auto:` or `@`.
- **Outcome unknown: retry with the same key.** After a 503 other than
  `read_only`, `key_locked`, `stale_map`, `slot_migrating` or
  `misconfigured`, after a 500, or with no answer at all, the write may
  or may not have been applied. Send the same request again with the
  **same** `Idempotency-Key` (kept at least 24 hours): it answers the
  stored result (`Idempotent-Replayed: true`) instead of writing twice. A
  new key would apply it a second time.
- **Act on `retryable` and `hint`.** Every error body has
  `{ error, reason, requestId, retryable, hint }`
  ([Errors](api.md#errors)). Branch on `error`. `retryable: true` means
  the same request, sent again after `Retry-After`, can succeed;
  `retryable: false` means something must change first, and `hint` says
  what, in one sentence. Do not parse `reason` or `hint`: their wording
  can change. Over MCP an error is a tool result with `isError: true`
  and the same body.
- **Conflicts: re-read, then send a new request.**
  `412 precondition_failed` (an `If-Match` / `If-None-Match` that failed)
  and `409 transaction_conflict` mean nothing was written and the data
  has moved on: read again, decide again, and send the new request under
  a new `Idempotency-Key`. `409 idempotency_conflict` means the key was
  used for a different request: use a new one.
- **No lost updates.** Write back with `If-Match: "<version>"` (MCP
  `if_version`) the version you read, or create with `If-None-Match: *`
  (`if_absent`). For several keys, commit a transaction that lists every
  key it read in `reads` ([Transactions](api.md#transactions)).
- **Transfers happen exactly once per transfer id.** The
  `Idempotency-Key` of `POST /ledger/transfers` (MCP `transfer_id`) is
  the transfer id: sending it again returns the stored transfer and moves
  no money. Use a fresh id for each new transfer, never reuse one, and
  keep it under the client's `accounts` prefixes. A refused transfer
  (`insufficient_funds`, say) moved nothing and is not remembered
  ([Ledger](api.md#ledger)).

## 7. Coordinate with other agents: leases and queues

Agents that share work need to agree on who does what. Two primitives
do that, inside the same scope and limits as keys
([Leases](api.md#leases), [Work queues](api.md#work-queues)).

- **A lease is a lock that expires.** `POST /leases/<name>/acquire`
  (MCP `lease_acquire`) with a `holder` and `ttlMs` (1,000 to 3,600,000)
  either takes it, with a new **fencing token**, or answers
  `409 lease_held` (retryable: try again after its `expiresAt`). Renew
  before it expires (`lease_renew`), release when done
  (`lease_release`). The name is a key: put it under your scope, and
  under the `{hash tag}` of the keys it guards.
- **Fence the writes a lease guards.** A holder can pause (a long tool
  call, a lost renewal) and wake up after its lease passed to another
  agent. Send the token with each such write: the header
  `X-Stratadb-Fence: <name>=<token>` on `PUT`/`DELETE /kv/<key>` and
  `POST /transactions/commit` (MCP `fence: { lease, token }` on
  `kv_put`, `kv_delete`, `transaction_commit`). The shard applies the
  write only if that token still holds the lease, in the write's own
  transaction; otherwise `409 lease_lost`, and nothing was written.
  Tokens only grow, so a token from before never passes again. Stop
  working on `lease_lost`: someone else has the work now.
- **A work queue hands each item to one claimer at a time.**
  `queue_enqueue` adds an item (any JSON value; with an
  `idempotency_key`, at most once). `queue_claim` takes the oldest ready
  items (1 to 32), hidden from other claimers for
  `visibility_timeout_ms` (default 30 s), each with a `claimToken`. Then
  `queue_ack` (done: deleted), `queue_release` (give it back, optionally
  after `delay_ms`), or `queue_extend` (more time). If you stall past the
  timeout, the item goes to the next claimer, and your ack answers
  `409 claim_lost`: do not ack or redo side effects you cannot undo; make
  the work itself idempotent, or fence it with a lease.
- **Failing items end as dead.** An item claimed `max_attempts` times
  (default 5) without an ack is dead: `queue_dead` lists them,
  `queue_stats` counts them; requeue or delete one with
  `POST .../dead/<id>/requeue` or `DELETE .../dead/<id>`.
- **Delivery is at least once.** A claim that lapses is handed out
  again, so the same item can be worked on twice; only the ack is at
  most once. Keep the visibility timeout above the work's time, and
  extend it for long work.

## 8. Changes a person decides: change sets and approvals

A client's `policy` ([Guard rails for agents](api.md#guard-rails-for-agents))
says how much an agent may do, and with whose say-so:

```json
{
  "name": "treasury-agent",
  "scope": { "ledger": "write", "accounts": ["treasury:"] },
  "policy": {
    "approval": { "transferOverMinor": 100000 },
    "budget": { "transferMinorPerDay": 5000000, "writesPerHour": 2000 },
    "delegation": true,
    "requireChangesets": { "prefixes": ["{config}:"] },
    "exactSuspension": true
  }
}
```

**Change sets.** A change set lets an agent show a person what it wants
to change before anything is written ([Change sets](api.md#change-sets)).
Any agent can use one; under a prefix in its client's
`requireChangesets`, it is the only way to write, and a direct write
there answers 403 `changeset_required`.

1. Stage the writes with `POST /changesets` (MCP `changeset_propose`):
   the `writes` of a commit, at most 16, plus an `Idempotency-Key`.
   Nothing is written and nothing is locked. The answer has an `id`,
   `status: "pending"`, `expiresAt` (a day by default) and a `diff`: for
   each key its version now, previews of its value now and of the
   proposed value, `change` (`created`, `updated`, `deleted` or `none`),
   and for a JSON object or array the `fields` that change. Show that
   diff to the user if they are watching.
2. Follow it with `GET /changesets/<id>` (MCP `changeset_status`). Poll
   slowly; a decision can take hours.
   - `applied`: written as one commit. `versions` has each key's new
     version. Rarely it carries a `failure` (`transaction_not_prepared`):
     the commit was decided but not confirmed, and a key whose version is
     `null` may not have been written. Read those keys to check before
     acting on them.
   - `conflicted`: a key changed after you staged, and nothing was
     written. `changed` lists the keys that moved. It can be empty: a
     key you staged as absent was created and deleted again, so it reads
     as absent now. Re-read the keys, then propose again if the change
     still makes sense.
   - `rejected` or `expired`: nothing was written. Read the operator's
     `note`; it may say why.
3. Never write around a refusal. Do not split the writes, and do not try
   another route: the commit, the undo and the MCP tools all check the
   same policy.

**Branches: try it first, then propose it.** When an agent needs to
work through a change (write a few keys, read them back, list the
prefix as it would be, adjust) before a person sees it, it makes a
[branch](api.md#branches): a private, copy-on-write copy of a prefix in
its scope. Writes on the branch change only the branch; reads on it see
the branch's writes and the live value of every other key. Nothing
reaches the live keys until the branch is proposed as a change set and
an operator approves it. The whole flow, over HTTP (MCP:
`branch_create`, then `kv_put`, `kv_get`, `kv_list` and `kv_batch_get`
with `branch`, then `branch_diff`, `branch_propose`, `changeset_status`,
or `branch_discard`):

```sh
# 1. Make a branch of a prefix in your scope (a whole {hash tag}).
curl -sX POST "$URL/branches" -H "authorization: Bearer $TOKEN" \
  -d '{"prefix":"{config}:","ttlSeconds":3600}'
# {"id":"br_9f1c...","prefix":"{config}:","status":"open","keys":0,...}

# 2. Write and read on it: the key-value routes, under /branches/<id>/.
curl -sX PUT "$URL/branches/br_9f1c.../kv/%7Bconfig%7D%3Abatch-size" \
  -H "authorization: Bearer $TOKEN" -d '50'
# {"key":"{config}:batch-size","outcome":"updated","version":1,"branch":"br_9f1c..."}
curl -s "$URL/branches/br_9f1c.../kv?prefix=%7Bconfig%7D%3A" \
  -H "authorization: Bearer $TOKEN"
# the prefix as the branch sees it: "branched": true on its own keys

# 3. See what it would change, against the live keys now.
curl -s "$URL/branches/br_9f1c...?prefix=%7Bconfig%7D%3A" -H "authorization: Bearer $TOKEN"
# {"status":"open","diff":[{"key":"{config}:batch-size","change":"updated","version":3,...}]}

# 4. Propose it: a change set, for an operator to decide.
curl -sX POST "$URL/branches/br_9f1c.../changeset?prefix=%7Bconfig%7D%3A" \
  -H "authorization: Bearer $TOKEN" -H "idempotency-key: tune-batch-1" -d '{}'
# {"id":"cs_7_...","status":"pending","diff":[...],"branch":{"status":"proposed",...}}

# 5. Follow the change set as any other.
curl -s "$URL/changesets/cs_7_..." -H "authorization: Bearer $TOKEN"
```

- A branch's own versions (1, 2, ... on the branch) have ETags of
  their own, `"b1"`, `"b2"`: `If-Match: "b2"` requires the branch's
  version of a key it wrote. The first write of a key remembers the
  live version it was made over, and the proposal requires every key
  to be still there; writing the key on the branch again keeps that
  version.
- If a live key changed since, the diff marks it `baseChanged: true`,
  and the proposal answers 409 `transaction_conflict` with `changed`,
  staging nothing. Read the key on the base (`GET /kv/<key>`), write it
  on the branch with `If-Match` set to that live version (`"7"`, MCP
  `if_base_version`), which **rebases** it, and propose again. The
  branch takes writes again after a proposal refused this way.
- A key the base did not have counts as changed if the base created it
  and deleted it again since, though it is absent again: its `changed`
  entry has `"now": null`. Delete it on the branch, then write it with
  `If-None-Match: *` (MCP `if_absent`), which rebases it onto the base
  as it is now.
- Once proposed, the branch takes no writes (409 `branch_closed`) and
  holds only the change set's id. While a proposal is being made, and
  after one whose answer was lost (503, a dropped connection) or an
  `idempotency_conflict`, the branch takes no writes: send the same
  proposal again (its `Idempotency-Key`). A proposal the coordinator
  refused outright (429, say) opens the branch again. A discard of it is
  refused (409 `branch_closed`) only if the proposal staged a change
  set; one the coordinator refused for good, staging nothing, can be
  discarded. `DELETE /branches/<id>?prefix=...` (MCP
  `branch_discard`) throws an open or proposed branch away; an
  unproposed one also expires (a day by default).
- A branch covers key-value reads and writes only: no transactions,
  undo, ledger, leases, queues, search, change feed or dry runs (400),
  values of up to 64 KiB of text, at most 16 keys (409 `branch_full`),
  and 8 open branches of yours per shard (64 with proposed ones). The
  `X-Stratadb-Branch` header of an earlier design answers 400 on every
  route. It is yours alone: your minted
  tokens share it within their own scope; any other client gets 404
  `branch_not_found`.
- A branch is scratch space, not storage: it moves with its slot, but
  it is not backed up, and an operator's promotion or restore drops it
  (404 `branch_not_found`). Make a new one and write again.
- A branch under a prefix in your `requireChangesets` is allowed: what
  it writes reaches the live keys only through review anyway. Every
  write on a branch counts against your `writesPerHour` budget, and is
  refused while you are suspended or read-only, as any write.

**Transfer approvals.** A transfer of more than `transferOverMinor`
answers 202 `status: "pending_approval"`: the money is held, nothing has
moved. Follow it with `GET /ledger/transfers/<id>` (MCP
`transfer_status`) and never resend it under a new id; an operator
approves or rejects it, or it expires (a day by default). A rejected or
expired one answers 409 `approval_refused` when sent again.

An agent cannot approve its own transfer or change set: no data token
can.

## 9. Several steps, undone if one fails: sagas

Some work takes more than one commit: reserve stock, charge the
customer, write the receipt. If the charge fails, the reservation must
be undone. A [saga](api.md#sagas) hands that whole plan to the server:
each step with its **compensation**, the step that undoes it. The server
runs the steps in order. If one fails for good, it runs the
compensations of the steps already applied, newest first. You get one
of three ends: `completed`, `compensated`, or `stuck` (an operator must
step in). You never have to clean up half a job yourself.

Use the right tool for the job:

- Writes that must land together, or not at all: **one transaction**
  (`POST /transactions/commit`), even across slots. Nobody ever sees
  half of it.
- Writes a person must see first: a **change set**.
- Steps that cannot be one commit (a transfer, then writes; writes
  under different tags that are too many for one commit; a step that
  waits for an approval), where an undo is the right answer to a
  failure: a **saga**. It is **not atomic**: between steps, and while
  it compensates, other readers see the steps land one by one.

A worked example: an order paid for from the customer's account.

```sh
curl -sX POST "$URL/sagas" -H "authorization: Bearer $TOKEN" \
  -H "idempotency-key: order-42" -d '{
  "steps": [
    { "kv": { "writes": [{ "key": "{order:42}:state", "value": "reserved" }],
              "reads":  [{ "key": "{order:42}:state", "version": null }] } },
    { "transfer": { "transferId": "order-42-pay", "fromAccount": "cust-42",
                    "toAccount": "shop", "amount": 1250 },
      "compensation": { "transfer": { "transferId": "order-42-refund" } } },
    { "kv": { "writes": [{ "key": "{order:42}:state", "value": "paid" }],
              "reads":  [{ "key": "{order:42}:state", "version": { "step": 0 } }] },
      "compensation": "none" }
  ]}'
# {"id":"sg_3_9a1f...","status":"completed","steps":[{"index":0,"state":"done",...},...]}
```

- Step 0 creates the order's state only if it does not exist yet
  (`version: null`). Its compensation is the default, `"restore"`: the
  key is put back as it was before (here, deleted), unless someone wrote
  it since.
- Step 1 charges the customer. A transfer step must name its
  compensation: here a refund, a transfer of its own id; its other
  fields default to the charge reversed.
- Step 2 marks the order paid, only if the state is still what step 0
  wrote (`{ "step": 0 }`: read your own step). It is the last step, so
  it may have no compensation.
- If the customer cannot pay (`insufficient_funds`), step 1 fails for
  good. Step 0 is restored, and the answer is `status: "compensated"`,
  with `failure: { "step": 1, "code": "insufficient_funds" }`.

Over MCP: `saga_start` with the same `steps`, then `saga_status` with the
`id`. `saga_list` lists your sagas; `saga_cancel` stops one.

What to know:

1. **Follow it to its end.** Most sagas end within the request. One that
   answers `running` is waiting: `waiting: "approval"` (a transfer held
   for an operator; a rejection fails the step and the saga
   compensates), `waiting: "client_suspended"` (it pauses while your
   client is suspended), `waiting: "read_only"` (maintenance mode), or a
   step whose answer was lost (the server
   sends it again by itself). Poll `GET /sagas/<id>` slowly.
2. **Send it again with the same `Idempotency-Key`** after a lost
   answer, never a new one. The same key answers the same saga, which
   never runs twice; a new key would start a second saga.
3. **Choose compensations that can work later.** A `"restore"` is
   refused if someone wrote the key after the step, because undoing it
   would destroy their write. A refused compensation is retried, and
   after 8 failures the saga is `stuck` (`stuckReason: "failing"`): an
   operator sees it, settles it by hand, and abandons or retries it. A
   key-value step whose answer stays lost for 23 hours (a long
   suspension, say) is `stuck` with `stuckReason: "in_doubt"`: the
   server no longer knows if it landed, and an operator checks. Keep the keys a saga writes to
   yourself, or name an explicit compensation that makes sense whatever
   happened since.
4. **Cancel to stop it.** `POST /sagas/<id>/cancel` (MCP `saga_cancel`)
   stops it going forward and compensates what it applied. A step whose
   outcome is not known yet is resolved first: nothing is undone before
   the server knows it was done. A saga past its `ttlSeconds` (an hour
   by default) is cancelled the same way.
5. **Your scope and guard rails hold for every step.** Every key and
   debited account of every step and compensation is checked when you
   start it, and each step is written as your client, through your
   budgets, suspension and approvals. A key under a `requireChangesets`
   prefix answers `changeset_required`: stage a change set instead. If
   the token that started the saga is revoked before a step starts, the
   saga compensates. A minted token may not start a saga whose
   `ttlSeconds` runs past its expiry (400 `invalid_request`): start long
   sagas with a token that lives long enough. Cancelling needs your
   token's scope over the compensations' keys and accounts too, and
   seeing a saga with transfers needs ledger read. A branch has no
   sagas.

## 10. Budgets and tokens for sub-agents

- **Budgets.** Past `transferMinorPerDay` minor units moved out in a UTC
  day, or `writesPerHour` writes in a UTC hour, requests answer 429
  `budget_exceeded` with `Retry-After` until the window resets: wait or
  stop, and tell the user. A dry run never counts. `GET /whoami` shows
  what is used and left.
- **Tokens for sub-agents.** With `delegation`, an agent can mint a
  sub-agent a token of its own (`POST /tokens`, MCP `token_mint`, the
  client's `mintToken()`) that is narrower (a subset of its scope, its
  own smaller budget) and short-lived (an hour by default, a day at
  most; 100 live at a time), and revoke it when the sub-agent is done
  (`DELETE /tokens/<id>`, MCP `token_revoke`). A minted token cannot
  mint. It acts as its client: the client's name on its writes and in
  metrics, the client's policy, approvals and suspension; its own id in
  the activity log (`tokenId`).

## 11. Look back: activity, attribution and undo

**What did I do?** An agent that lost its context (a crash, a new
session, a handoff to another agent) can ask instead of guessing:
`GET /me/activity` (MCP tool `my_activity`, resource
`stratadb://me/activity`, the client's `activity()`) lists its own
recent writes, newest first ([Activity log](api.md#activity-log)). Each
entry has the route's name, the method, the status or error code, the
time, the `x-request-id` you sent and the first 16 hex digits of the
SHA-256 of its `Idempotency-Key`, never keys or values; a minted token
sees only its own entries, an OAuth connection only its own grant's.

- **Match your steps.** Send `x-request-id: <your step id>` (1 to 64 of
  `A-Z a-z 0-9 _ -`) with each write, and look for it in
  `clientRequestId`; or compare `idempotencyKeyRef` with the SHA-256 of
  the key you meant to use.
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
  in it (`count`, `lastAt`); their own `x-request-id` is then not kept.
- Entries appear just after the response, so wait a moment before
  concluding the newest is missing. The log keeps 10,000 entries and 30
  days. `API_TOKEN` is not recorded.

**Every change names who made it.** The change feed's `by`, a ledger
entry's `by` and an account's `createdBy` are the client of the token
that wrote it. Follow your own changes with
`GET /kv-changes?prefix=&cursor=&by=<your client>` (MCP `kv_changes`
with `by`; `whoami` says your client name)
([Who wrote what](api.md#who-wrote-what)).

**Undo a mistake within five minutes.** Before a batch of writes, take
the prefix's feed cursor (`kv_changes` without a cursor). To take them
back, `POST /kv-undo` (MCP `kv_undo`) with that cursor and the prefix,
and `by` your client name: every key you changed goes back to what it
was, in one commit, and keys you created are deleted. If someone wrote
one of those keys since, nothing is undone and the 409
`transaction_conflict` lists them in `changed`: decide again, never
overwrite. More than 16 changed keys answer 400 with `changedKeys`:
undo them with `keys`, a page at a time. Dry-run the undo to see the
plan first. Sent again with the same `Idempotency-Key`, an undo answers
what it answered the first time (`Idempotent-Replayed: true`), so a lost
answer is safe to retry. Past five minutes (410 `cursor_expired`), ask an operator
to restore from a backup. Ledger transfers are never undone: send a
transfer back ([Undo](api.md#key-value)).

## 12. When an operator steps in

An operator can stop a client without deleting it (the kill switch;
[Suspending a client](api.md#suspending-a-client)): its writes stop at
once (each shard refuses them itself), its reads within about 10
seconds. Its requests then answer 403 `client_suspended`
(not retryable), from every credential of the client: its token, the
tokens it minted, its OAuth connectors, its MCP tool calls.

- This request did nothing (for a write with an `Idempotency-Key`, an
  earlier attempt with the same key may already have landed). Stop, do
  not retry, and tell the user.
- You may still let go of what you hold: release a lease, ack or release
  a queue item you claimed, revoke a token you minted.
- `GET /whoami` (which still works) shows
  `suspended: { since, until, scope }`. With `scope: "writes"` reads
  still work, so you can report what you did; with an `until`, it lifts
  by itself then.
- A change set you proposed cannot be approved while you are suspended.
  One approved just before, whose commit was not decided yet, ends
  `conflicted` with `failure: "client_suspended"`, nothing written:
  propose it again once you are resumed, if it is still wanted.

## Tracing your agent

Cloudflare's agent tracing records what an agent built on the Agents SDK
does as OpenTelemetry GenAI spans: an `invoke_agent` span, and under it a
`chat` span per model call and an `execute_tool` span per tool call,
with `gen_ai.agent.name`, `gen_ai.agent.id` and `gen_ai.conversation.id`.
The agent sends them through an `otlp` binding (`env.OTLP`) to the
Agents dashboard, which keeps them 7 days and can export them to other
OpenTelemetry destinations. stratadb is one of the tools such an agent
calls; it is not an agent, and records no spans of its own.

**stratadb keeps Workers traces off.** The platform's spans for a Worker
record each request's URL (`url.full`, `url.path`), and stratadb's paths
hold keys and account ids, which nothing it records may carry
([THREAT-MODEL](../THREAT-MODEL.md) G1). So its Worker has
`observability.traces.enabled` false in `cloudflare.config.ts` (a test
holds it there), adds no spans, and sends no telemetry anywhere. What it
gives an agent's trace instead is a correlation id in its logs.

### Find a tool call in stratadb's logs

Send the active span's W3C `traceparent` with each request. stratadb
logs its trace id as `traceId` (only the trace id: never the header, its
parent id or `tracestate`), and the operator finds every log line of the
call by it. A malformed header is ignored and the call goes on.
Cloudflare does not yet pass trace context on to services outside it by
itself, so send it yourself:

- **With the [TypeScript client](../client/README.md#options)**, give
  `traceContext`, which each call reads when it is made, from the Worker's
  active span:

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

  A value that is not well formed is dropped, not sent, and never fails
  the call.

- **Over HTTP**, send a `traceparent` header of `00-`, the 32 hex digits
  of the trace id, `-`, the 16 of the span id and `-01`, in lower case,
  neither id all zeros.
- **Over MCP**, if your MCP client can add headers to its requests, add
  `traceparent` to `POST /mcp`: the request's `request` line and the
  `mcp tool call` (or `mcp resource read`) line of each tool call in it
  carry its `traceId`, beside the same `requestId`.
- **Without tracing**, or as well, send `x-request-id: <your step id>`
  (1 to 64 of `A-Z a-z 0-9 _ -`): stratadb logs it as `clientRequestId`
  and keeps it in [your activity](#11-look-back-activity-attribution-and-undo).
  The client sends it from `traceContext` as `requestId`.

Every answer also carries `x-request-id`, stratadb's own request id: an
error body has it as `requestId`. Recording it in your span (as an
attribute your code sets) ties the span to that one request.

### Keep keys and values out of your traces

Agent tracing records content **by default**: the messages, the system
instructions, the tool definitions, and the arguments and results of
tool calls. A stratadb tool call's arguments and results are your data:
keys, values, account ids and amounts. Recorded, they are kept for 7
days, shown to whoever can see the dashboard, and sent on with every span
you export. Turn it off for stratadb's tools. The options sit next to
`exporter`, and each takes a boolean or a function:

- `toolCalls: false` records no tool call's arguments or results; or a
  function that answers false for stratadb's tools (the MCP tools'
  names, `kv_get`, `kv_put`, `ledger_transfer` and the rest) keeps
  recording for your other tools;
- `content: false` records none of the content categories (`messages`,
  `systemInstructions`, `tools`, `toolCalls`, `errors`);
- `messages` too, if the model's messages repeat what it read: a value it
  quotes is in the message;
- `errors` too, where it would record a stratadb tool's error: an
  error's `reason` can name a key or an account.

Tool names, token usage, timings and status are always recorded, which
says nothing of your data. As an illustration of Cloudflare's documented
options, not code stratadb ships:

```ts
// On a Think agent:
tracing = { exporter: this.env.OTLP, toolCalls: false };

// With the AI SDK, wrapped by wrapAISDK:
otlpTracing({ exporter: env.OTLP, toolCalls: false });
```

**Name the agent, not its data.** Make `gen_ai.agent.name` one fixed name
for the agent's code, never a stratadb client name, a key or anything a
user typed; nor build `gen_ai.conversation.id` from a key. The agent's
name and ids are on every span, whatever the content options say.

## What the operator sees

Everything below takes the admin token, which no agent holds; the
[runbook](runbook.md#an-agent-misbehaves) walks through an incident.

- **Stop an agent** with `POST /admin/clients/<name>/suspend`
  (optionally `{ "reason", "scope": "writes", "forSeconds" }`). It is
  handed to every shard before it answers, and its writes stop there at
  once; `drained: true` says none lands after the answer. Short of that
  (a shard not reached, `shards.pending`), a client with `writesPerHour`
  or `exactSuspension: true` in its policy is still stopped at its gate
  at once, any other within about 10 seconds (`effectiveBy`); send the
  call again. A
  suspension is per client: it pauses every sub-agent of the client too
  (revoke one minted token to cut off just that sub-agent). Lift it with
  `POST /admin/clients/<name>/resume`.
- **See what it did** with `GET /admin/clients/<name>/activity` (filter
  with `token`, `grant`, `route`, `outcome`, `since`), and which keys it
  changed with `GET /kv-changes?prefix=&by=<name>` under each prefix it
  may write (there is no listing across the whole deployment).
- **Put things back** with `POST /kv-undo` and `by` within five minutes
  (with a data token that may write there), or by restoring keys from a
  backup ([runbook](runbook.md#putting-back-a-few-keys)). A ledger
  transfer is undone only by a transfer back; its entries name the
  client.
- **Decide what waits for a person**: pending transfers
  (`GET /admin/approvals`, then `.../approve` or `.../reject`;
  [runbook](runbook.md#transfer-approvals)) and change sets
  (`GET /admin/changesets`, then approve or reject with a `note` the
  agent will read; [runbook](runbook.md#reviewing-change-sets)).
- **Keep values in shape** with [key schemas](runbook.md#key-schemas).
  Try a new schema in warn mode first, then enforce it.
- **Let agents search** a prefix with `PUT /admin/search/<prefix>` (text
  search needs nothing more; semantic search needs Workers AI and
  Vectorize bindings), and **push its changes** to a Cloudflare Queue
  for agents and services that react to them with
  `PUT /admin/push/<prefix>` and a `CHANGES_QUEUE` binding. Both are
  off, and cost nothing, until you set a prefix; `GET /admin/search` and
  `GET /admin/push` show each shard's progress
  ([deploying](deploying.md#enable-search),
  [deploying](deploying.md#enable-change-push),
  [runbook](runbook.md#search-and-change-push)).
- **Chart each agent.** Each request's metric names its client, its kind
  of credential and its error code: requests, error rates, budget
  refusals and suspended refusals per agent are queries in the
  [runbook](runbook.md#per-agent). Give each agent its own client, so
  its scope, rate limit, logs and metrics are its own, and one can be
  cut off without touching the others.
- **Cut an agent off** for good by deleting its client
  (`DELETE /admin/clients/<name>`): its token and the tokens it minted
  stop working within about two minutes, and its OAuth grants are
  revoked (`GET /admin/oauth/grants` lists them). To rotate,
  create a second client, move the agent to it, then delete the first
  ([runbook](runbook.md#tokens)).
- **Stop every write at once** with read-only maintenance mode
  (`readOnly` in [the runtime configuration](runbook.md#runtime-switches)):
  writes answer 503 `read_only`, reads keep working.

## Every error, and what to do

Each code's `retryable` and `hint` say what to do next; this table is
the same guidance by kind of recovery. Every check of the repository
runs a scripted agent that reads only `retryable`, `hint`,
`Retry-After` and the routes a hint names, through MCP
(`test/e2e/agent-eval.test.ts`; `node scripts/agent-eval.mjs` prints its
scorecard): it must decide this recovery for every code, and recovers
for real from the 19 it can bring about in a test (a stale version, a
suspension, read-only mode, a lease taken over...). The others (the
internal and operator codes, a slot mid-move) are answered once as the
Worker would, and only the decision and the request it leads to are
tested.

| Do this                                                   | After                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wait `Retry-After`, then send the same request (same key) | `rate_limited`, `budget_exceeded` (its window resets), `read_only`, `key_locked`, `stale_map`, `slot_migrating`, `overloaded`, `unavailable`, `transfer_in_progress`, `transaction_not_prepared`, `transfer_not_prepared`, `internal` (and report the `requestId` if it repeats) |
| Wait for the other job or holder, then try again          | `lease_held` (`GET /leases/<name>`, MCP `lease_get`, shows its `expiresAt`), `queue_full`, `rebalance_in_progress`, `snapshot_in_progress`                                                                                                                                       |
| Re-read, then send a new request based on what you read   | `precondition_failed`, `transaction_conflict`, `snapshot_expired`, `cursor_expired`                                                                                                                                                                                              |
| Fix the request as `reason` (and `violations`) says       | `invalid_request`, `schema_violation`, `keys_not_colocated`, `payload_too_large`, `method_not_allowed`, `account_conflict`, `balance_limit_exceeded`, and the operator's `backup_incomplete`, `restore_target_not_empty`, `promotion_refused`                                    |
| Create what is missing first                              | `account_not_found`, `insufficient_funds` (credit it, then a new transfer id), `not_found`, `client_exists` (an operator's), `branch_not_found` (a new branch), `branch_full` (propose or discard a branch)                                                                      |
| Send it under a new `Idempotency-Key`                     | `idempotency_conflict`                                                                                                                                                                                                                                                           |
| Take the lease or the work again                          | `lease_lost`, `claim_lost`                                                                                                                                                                                                                                                       |
| Stage a change set for a person (`changeset_propose`)     | `changeset_required`                                                                                                                                                                                                                                                             |
| See what the token may do (`whoami`), then stop or narrow | `forbidden`                                                                                                                                                                                                                                                                      |
| Stop and ask a person                                     | `client_suspended`, `approval_refused`, `unauthorized` (a new token), `search_unavailable` (index the prefix), `misconfigured`, `branch_closed` (its change set waits for an operator)                                                                                           |
| Stop and report the `requestId`                           | `slot_state_conflict`                                                                                                                                                                                                                                                            |

`unsupported` is the TypeScript client's own: the server lacks the
feature (`features` in `whoami`), and nothing was sent.

## Limits

The numbers are in `GET /whoami` `limits`. The ones an agent meets most:
keys of at most 512 bytes; values of at most 65,536 bytes in a
transaction, a change set or a queue item, and 25 MiB in a `PUT`; 100
keys in a batch read, 64 in a transaction read, 16 writes in a commit, a
change set, an undo or a branch; a listing or feed page of at most 1,000; 600
requests a minute per client (429 `rate_limited` with `Retry-After`
beyond). A search (not in `limits`) takes a query of 1 to 1,000
characters and answers at most 50 results.

## What an agent cannot do

No data token, and so no agent, reaches `/admin`: it cannot create or
delete clients, change the configuration, rebalance, back up, restore,
audit, approve a transfer held for approval, decide a change set, set a
key schema, index a prefix for search or push its changes, or suspend
or resume a client. No MCP tool calls an operator
route. An agent sees only the keys and accounts its scope names, and a
read-only agent changes nothing.

## Try it locally

Two scripts drive a local Worker (`npm run dev`) through the agent
features. Each refuses any host but `localhost` and `127.0.0.1`, reads
the admin token from `STRATADB_ADMIN_TOKEN` only (never from a file),
and prints no token. Each creates the clients it needs and deletes them
when done (the conformance check also the search prefix it indexes). Their steps are in `scripts/agents-local.mjs`, which the test
suite also runs against the Worker (`test/e2e/agents-local.test.ts`), so
they follow the code.

- **`node scripts/agent-conformance.mjs`** checks the agent contract and
  prints PASS or FAIL per step: `whoami`; a dry run that writes nothing;
  an idempotent retry (and `idempotency_conflict` for another body); a
  schema violation's shape; `retryable` and `hint` on errors; MCP
  `tools/list` and a tool call; a change set staged; a lease and its
  fence; a text search (`search_unavailable` before a prefix is indexed,
  then a key found by a word of its value: text search needs no binding,
  so a local Worker always has it); and the activity log recording the
  writes. It exits 1 when a step fails.
- **`node scripts/playground.mjs`** plays a narrated multi-agent demo: a
  planner agent mints narrow tokens for two workers; the workers claim
  jobs from a queue, take leases and write with fences, and one that
  stalls is fenced out (`lease_lost`, `claim_lost`); one tries a key
  outside its scope (`forbidden`); one stages a change set that the
  operator approves; then the operator suspends the planner's client
  when a worker misbehaves, reads that worker's activity, undoes its
  last write and resumes the client. `--keep` keeps the clients to look
  around.

Both take `--url=http://127.0.0.1:8787` (or `STRATADB_URL`) for another
local port.

- **`node scripts/agent-eval.mjs`** prints the agent evaluation's
  scorecard: per error code, the recovery the scripted agent chose, the
  outcome and its tool calls. It needs no running Worker (it runs inside
  workerd) and calls no model.
