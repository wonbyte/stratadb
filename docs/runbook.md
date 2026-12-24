# stratadb runbook

How to operate stratadb: what to look at, and what to do when something is
wrong. Commands use three placeholders. Operator routes (below `/admin`)
take the admin token; data routes take the API token, and neither token
opens the other's routes:

```sh
export URL=https://db.example.com    # your deployment's address
export AUTH="authorization: Bearer <ADMIN_TOKEN>"
export DATA_AUTH="authorization: Bearer <API_TOKEN>"
```

Worker names and datasets below are the defaults in `cloudflare.config.ts`
(`stratadb`, `stratadb_requests`); use yours if you changed them. Serve
a deployment with real data on a custom domain, not on its `workers.dev`
address: the Cache
API is a no-op on `workers.dev`, so the read cache would never hit there.

## What has and has not been verified

Everything in this repository is covered by the test suite, which runs
inside the real Workers runtime (workerd) locally and in CI. The following
can NOT be reproduced locally, so they are first exercised on a real
deployment: try them on a throwaway one, and watch the first deploy of a
deployment closely, before real data depends on it.

| Area                                     | Why it could not be verified locally            |
| ---------------------------------------- | ----------------------------------------------- |
| A deploy itself                          | needs a Cloudflare account                      |
| Automatic creation of KV and R2          | happens on the first real `cf deploy`           |
| KV propagation delay (shard map, config) | local KV is instantly consistent                |
| Cache API across locations and its TTLs  | one local cache; simulator ignores fake timers  |
| Analytics Engine data and queries        | local binding accepts writes but stores nothing |
| Rate limiting across locations           | one local counter                               |
| Behaviour during a Worker deploy         | version skew between Worker and objects         |
| Real latency and throughput              | `scripts/load.mjs` has only been run locally    |

## Daily checks

```sh
curl -s "$URL/health"                              # liveness, no auth
curl -s -H "$AUTH" "$URL/admin/audit"              # invariants
curl -s -H "$AUTH" "$URL/admin/shard-map" | jq '.moves | length'
curl -s -H "$AUTH" "$URL/admin/shards/shard-0/backup" | jq .status
curl -s -H "$AUTH" "$URL/admin/sagas?status=stuck" | jq '.sagas | length'
```

Healthy means: `consistent: true`; `pendingHolds` at or near zero and not
growing; no moves unless a rebalance is running; each shard's `shippedLsn`
within a second or two of `currentLsn`; no [stuck sagas](#stuck-sagas).

The audit reads every account of every shard, and each shard serves
nothing else while it is being read. That is quick on small shards; on
large ones, run it at a quiet time. The read-only smoke test that ends a
deploy deliberately does not run it.

## Alerts

Set these up in the Cloudflare dashboard (Notifications); nothing in this
repository sends alerts:

| Alert                         | Fires when                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `stratadb: /health failing`   | the health check on `<host>/health` fails twice in a row, and again when it recovers |
| `Workers: new error detected` | Workers Observability finds a new kind of error in any Worker of the account         |

Add the latency check (below) on a schedule of your own.

Both send email to the account's address. The health check (under the
zone's Health Checks) probes once
a minute from Cloudflare's locations; `/health` is exempt from the WAF rule
and the rate limit, so it reaches the Worker. The health check proves the
Worker is up, not that the shards are: a backlog, a stuck move or a failing
audit only shows in the logs and the daily checks above.

### Latency check

`scripts/latency-check.mjs` reads the last hour of request metrics from
Analytics Engine and fails (exit status 1) when:

- a route that served at least 50 requests in the hour is over its budget:
  `/kv` p99 1,500 ms, `/transactions/commit` p99 1,500 ms,
  `/ledger/transfers` p99 2,000 ms; or
- more than 1% of all requests answered 5xx.

The budgets sit well above normal; set your own from what your
deployment measures, with `--budget` (see the script's header for the
format). A rise in `/kv` p99 with no deploy is usually cache misses: the
access log's `caller` field tells which application's caller makes them.

It needs a Cloudflare API token with only **Account > Account Analytics >
Read**, for this one account. Nothing runs it for you: run it by hand, or
hourly from a scheduler you control (cron on a machine of yours, for
example), and alert on a non-zero exit:

```sh
CLOUDFLARE_ACCOUNT_ID=... ANALYTICS_API_TOKEN=... \
  node scripts/latency-check.mjs --window=180 --dataset=stratadb_requests
```

Without the token it passes with a warning. Its output lists every route's
request count, 5xx count and p50/p95/p99. A breach in one hour with
nothing in the logs is usually a burst of cold reads: watch the next hour.
Two in a row, or 5xx, warrant a look at the logs.

## Logs

Every log line is one JSON object (Workers Logs, `npx cf observability
tail --worker stratadb`, or `npx wrangler tail stratadb`). Useful fields
are below.

Neither tail is filtered like Workers Logs: each can stream an
invocation's trace event to your terminal, with the request's URL (its
path names keys, account ids, prefixes and cursors), and with
`--format json` its headers. Keep its output out of shared terminals,
tickets and chat, and filter it down to the `logs` you need before
keeping any.

| Field                                    | Meaning                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------ |
| `level`                                  | `info`, `warn`, `error`. Start with `warn` and above                     |
| `message`                                | what happened: `request`, `transfer decided`, ...                        |
| `requestId`                              | one HTTP request, across Worker and Durable Objects                      |
| `transferRef`                            | one transfer, on the coordinator's and shards' lines                     |
| `txnRef`                                 | one transaction commit: single-slot (`kv commit`) or multi-slot (below)  |
| `errorName`, `errorCode`, `errorMessage` | what failed; a domain error has a code, no message (nor a `SyntaxError`) |
| `traceId`, `spanId`                      | W3C trace context, on the `request` line; `traceId` on MCP lines too     |
| `route`, `status`, `durationMs`, `cache` | on the `request` line                                                    |
| `shard`                                  | which shard logged the line                                              |
| `moveId`, `fromShard`, `toShard`, `slot` | a slot move, on `slot move committed` / `slot move aborted`              |
| `promotionId`, `copy`, `sourceShard`     | a promotion; `sourceShard` is also a restored copy's source              |
| `fromLsn`, `toLsn`                       | how far a restored copy advanced (`restored copy advanced`)              |

To follow a request: filter on `requestId` (it is in every response as
`x-request-id`). To follow a transfer: filter on `requestId`, or on its
id: the coordinator's and the shards' lines name it by `transferRef`,
the first 16 hex digits of the SHA-256 of the transfer id (the
`Idempotency-Key` the client sent), because a transfer id usually starts
with an account's id; compute it with
`printf %s "$TRANSFER_ID" | sha256sum | cut -c1-16`. A lost leg's
accounts (`lostLegs`) are logged the same way. A transaction commit
(`POST /transactions/commit`), single-slot (the shard's `kv commit` line)
or multi-slot (the coordinator's and shards' lines), is followed on
`txnRef`, computed the same way from the idempotency key as stored: the
`Idempotency-Key` the client sent for a client with the whole key space,
and `@<client>:<Idempotency-Key>` for a key-scoped client (`<client>` is
its name in `/admin/clients`). A key-scoped client's key too long for
that form is stored as `@<client>.` and a digest of it, so look such a
commit up by `requestId` instead. Paths are deliberately not logged,
because they contain keys and account ids; nor is a domain error's
reason (the text a client sees, which can name a key or an id): an error
is logged by its `errorCode`. A failure of the Cache API (whose
messages quote the entry's URL, a key) or of the rate limiter (whose may
quote a client address) is logged by its `errorName` alone (`cache write
failed`, `cache read failed; treated as a miss`, `rate limiter
unavailable; request allowed`); a failed cache read is answered by the
shard, as a miss. The platform's own per-request lines
(Workers Logs invocation logs, which record the URL and headers) and
traces are turned off in `cloudflare.config.ts` for the same reason, so every
line in Workers Logs is one of the Worker's own.

Messages worth alerting on:

| Message                                              | Meaning                                                           |
| ---------------------------------------------------- | ----------------------------------------------------------------- |
| `unhandled error`                                    | a bug; has the stack                                              |
| `rebalance step failed`                              | a slot move is retrying                                           |
| `slot move aborted without its target`               | an abort gave up on an unreachable target; is that shard gone?    |
| `transfer recovery attempt failed`                   | a coordinator cannot reach a shard                                |
| `transaction recovery attempt failed`                | the same, for a multi-slot key-value commit (`txnRef`)            |
| `backup to R2 failed`                                | log shipping or a snapshot failed                                 |
| `backup backlog: change records are not reaching R2` | over 10,000 unshipped records; the shard's storage is filling     |
| `in-doubt resolution failed`                         | a shard could not settle its holds                                |
| `API_TOKEN secret is not configured`                 | every data request is being refused                               |
| `ADMIN_TOKEN secret is not configured`               | every operator request is being refused                           |
| `rate limiter unavailable; request allowed`          | limiting is failing open                                          |
| `orphan sweep failed`                                | the orphan sweep could not finish a page; the next run repeats it |

### Dashboard views of the Durable Objects

Three views in the Cloudflare dashboard (**Workers & Pages** >
**Durable Objects**, then a namespace: `Shard`, `Directory` or
`Coordinator`) help with an incident without logging anything more:

- **One object's logs.** Workers Logs tag each Durable Object's lines
  with its instance id, `$workers.durableObjectId`. Take the id from one
  line of the object you are after (a shard's lines also carry its
  `shard` name; a pooled coordinator's do not), then filter on it to see
  everything that object logged, across requests and alarm runs. The
  namespace's **Metrics** tab filters its charts the same way, by id or
  by name (`shard-3`, `directory`). Traces stay off (`cloudflare.config.ts`,
  G1 in THREAT-MODEL.md): do not turn them on to get per-instance spans,
  because their spans record request URLs, which name keys and account
  ids. The logs are enough.
- **Memory Usage.** The Metrics tab of the Worker and of each namespace
  has a Memory Usage chart (p50 to p999 of the isolate's memory, against
  the 128 MB limit), with deploys marked. A climb that starts at a
  deploy is a regression of that version; a slow climb between deploys
  points at something held in memory that should be in storage. An
  object that reaches the limit is restarted and recovers from storage,
  but every request in flight on it fails.
- **Deployments.** Each namespace has a read-only **Deployments** tab:
  the Worker versions live for it, with the configured and the actual
  share of traffic, and requests, errors and wall time per version. After
  a deploy it shows objects still on the old version (see "Old and new
  code side by side" below): wait for the old version's actual share to
  fall to zero before a rebalance or a promotion. Its numbers come from
  analytics and lag by a few minutes, so five minutes after the deploy
  is the bound to rely on. Rolling back is still done from the Worker
  (see "Deploying").

## Metrics

The dataset in `cloudflare.config.ts` (`stratadb_requests` by default), in Workers
Analytics Engine.

Request rate, errors and latency by route, last hour:

```sql
SELECT
  blob1 AS route,
  SUM(_sample_interval) AS requests,
  SUM(IF(blob4 = '5xx', _sample_interval, 0)) AS errors,
  quantileExactWeighted(0.5)(double1, _sample_interval) AS p50_ms,
  quantileExactWeighted(0.99)(double1, _sample_interval) AS p99_ms
FROM stratadb_requests
WHERE index1 NOT IN ('transfer', 'export', 'search', 'push') AND timestamp > NOW() - INTERVAL '1' HOUR
GROUP BY route
ORDER BY requests DESC
```

Latency by caller and data centre (`blob6` is the caller a client names in
`x-stratadb-caller`, `blob7` the Cloudflare data centre). Background jobs,
such as a once-a-minute cron, run in whichever data centre Cloudflare picks
and often hit a cold isolate there; tag them (`x-stratadb-caller: cron`) so
they do not hide in, or distort, the user-facing latency:

```sql
SELECT
  blob6 AS caller,
  blob7 AS colo,
  SUM(_sample_interval) AS requests,
  quantileExactWeighted(0.5)(double1, _sample_interval) AS p50_ms
FROM stratadb_requests
WHERE index1 NOT IN ('transfer', 'export', 'search', 'push') AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY caller, colo
ORDER BY requests DESC
```

Cache hit rate of key-value reads (a value of at most 1,024 characters
is always a `miss`: the shard sends it with its version check, which is
cheaper than looking it up):

```sql
SELECT blob5 AS cache, SUM(_sample_interval) AS reads
FROM stratadb_requests
WHERE blob1 = '/kv' AND blob2 = 'GET' AND timestamp > NOW() - INTERVAL '1' HOUR
GROUP BY cache
```

Cross-shard transfer outcomes, and how many needed recovery:

```sql
SELECT
  blob2 AS outcome,
  blob3 AS failure,
  SUM(_sample_interval) AS transfers,
  SUM(IF(double1 > 0, _sample_interval, 0)) AS needed_recovery
FROM stratadb_requests
WHERE index1 = 'transfer' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY outcome, failure
```

### Per agent

Each request's data point also names who made it: `blob8` the client
(`default` for `API_TOKEN`, `admin` for the admin token, `""` when the
request did not authenticate), `blob9` the kind of credential
(`api-token`, `client-token`, `delegated-token` for a token a client
minted, `oidc`, `oauth`, `admin-token`) and `blob10` the error code of
an error answer (`""` for a success). Give each agent its own client and
these chart it on its own. A client name is a label an operator chose,
already in the `request` log line; the dataset never holds a key, path,
token or id (THREAT-MODEL.md, G1). Data points written before these
fields existed read them as `""`.

One caveat: an MCP request is one data point for `/mcp`, whatever tools
it called, and a tool's error is answered inside a 200 (`isError`), so
`blob10` is `""` for it. Errors of MCP tool calls are in the client's
[activity log](#an-agent-misbehaves) (writes) and the `request` log
lines, not here.

Requests, errors and latency per agent and credential, last hour:

```sql
SELECT
  blob8 AS client,
  blob9 AS credential,
  SUM(_sample_interval) AS requests,
  SUM(IF(blob4 = '4xx', _sample_interval, 0)) AS refused,
  SUM(IF(blob4 = '5xx', _sample_interval, 0)) AS failed,
  quantileExactWeighted(0.5)(double1, _sample_interval) AS p50_ms,
  quantileExactWeighted(0.99)(double1, _sample_interval) AS p99_ms
FROM stratadb_requests
WHERE index1 NOT IN ('transfer', 'export', 'search', 'push') AND blob8 != ''
  AND timestamp > NOW() - INTERVAL '1' HOUR
GROUP BY client, credential
ORDER BY requests DESC
```

Error rate per agent, and which errors, last day (a high `forbidden` or
`changeset_required` count is an agent trying what its scope or policy
does not allow; `lease_lost` and `claim_lost` one that stalls):

```sql
SELECT
  blob8 AS client,
  blob10 AS error,
  SUM(_sample_interval) AS answers
FROM stratadb_requests
WHERE index1 NOT IN ('transfer', 'export', 'search', 'push') AND blob8 != ''
  AND blob10 != '' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY client, error
ORDER BY answers DESC
```

```sql
SELECT
  blob8 AS client,
  SUM(_sample_interval) AS requests,
  SUM(IF(blob10 != '', _sample_interval, 0)) / SUM(_sample_interval) AS error_rate
FROM stratadb_requests
WHERE index1 NOT IN ('transfer', 'export', 'search', 'push') AND blob8 != ''
  AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY client
ORDER BY error_rate DESC
```

Spend and budget refusals per agent, last day: transfers accepted
(committed, or held for approval: 2xx), and requests refused by a
budget, an approval decision or the rate limit. The dataset counts
transfers, not amounts: what a client has moved today, and what its
budget leaves, is in its `GET /whoami` (`budget`), and each transfer's
amount in its accounts' entries, which name the client (`by`).

```sql
SELECT
  blob8 AS client,
  SUM(IF(blob1 = '/ledger/transfers' AND blob2 = 'POST' AND blob4 = '2xx',
    _sample_interval, 0)) AS transfers,
  SUM(IF(blob10 = 'budget_exceeded', _sample_interval, 0)) AS budget_refusals,
  SUM(IF(blob10 = 'approval_refused', _sample_interval, 0)) AS approvals_refused,
  SUM(IF(blob10 = 'rate_limited', _sample_interval, 0)) AS rate_limited
FROM stratadb_requests
WHERE index1 NOT IN ('transfer', 'export', 'search', 'push') AND blob8 != ''
  AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY client
ORDER BY budget_refusals DESC
```

Refusals of suspended clients, by credential, last day: an agent that
keeps knocking after its [suspension](#an-agent-misbehaves) (it should
stop at the first `client_suspended`), or a minted token or OAuth
connector you did not know it had:

```sql
SELECT
  blob8 AS client,
  blob9 AS credential,
  SUM(_sample_interval) AS refused
FROM stratadb_requests
WHERE index1 NOT IN ('transfer', 'export', 'search', 'push')
  AND blob10 = 'client_suspended' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY client, credential
ORDER BY refused DESC
```

## Deploying

Nothing deploys automatically: GitHub Actions only runs the checks. Deploy
by hand from an up-to-date `main` whose CI passed, then run the read-only
smoke test, and nothing else, against a deployment with real data
([deploying](deploying.md#deploy-to-your-own-account)):

```sh
git switch main && git pull --ff-only && npm ci && npm run check
npx cf deploy --durable-objects-code-update-mode deferred --durable-objects-code-update-max-delay 300
SMOKE_URL=$URL SMOKE_API_TOKEN=... SMOKE_ADMIN_TOKEN=... \
  node scripts/smoke.mjs --read-only
```

Nothing exercises a new version on Cloudflare before the deployment gets
it: review the change before deploying, because whoever deploys is the
last check.

- **Always a whole `cf deploy`.** The configuration declares Durable
  Object classes in `exports`; version uploads and gradual rollouts are
  rejected. Never run a plain `wrangler deploy` here: Wrangler does not
  read `cloudflare.config.ts`, finds no configuration of its own and
  offers to set the directory up as a static site.
- **Always pass the two code update flags** shown above. Durable Object
  code updates are deploy options, not part of `cloudflare.config.ts`; a
  deploy without them uses Cloudflare's default, which may differ from
  the window described under "Old and new code side by side".
- **A deploy that changes `exports` cannot be rolled back across.** Adding,
  renaming or removing a Durable Object class is one-way. Ship such a
  change on its own.
- **Schema and RPC changes are expand-then-contract.** Old code must work
  against the new schema and the new code against the old, because a
  rollback (and the moment of a deploy) mixes versions. Never edit a
  migration that has been deployed; add a new one.
- **Never deploy or roll back while a promotion is in progress**
  (`GET /admin/shard-map` shows one under `promotion`). A deploy mixes
  versions for a moment, and a promotion step that reaches a shard still
  on the other version can find the method it needs missing: the
  Directory logs `promotion waits for shards not yet upgraded` and retries
  until every shard runs the new code, while the source's slots answer 503. Let the promotion finish (or be abandoned) first.
- **Decide pending transfer approvals before rolling back** past the
  release that added them (`GET /admin/approvals` empty). Older
  coordinator code does not know the approval columns: it would treat a
  transfer waiting for approval as an ordinary prepared one and commit
  it. During the deploy that adds them, a Worker on the new code proposes
  to a coordinator still on the old one, which has no `propose`: the
  request fails (503, nothing moved) rather than running unapproved; the
  client retries with the same key.
- **Rolling back past branches** (the release that added `/branches`)
  fails closed: a branch is read and written only under
  `/branches/<id>/...`, which older code answers 404 (the client
  library throws it as an error, never as an absent key), and older
  code ignores nothing an agent could mean as a branch write. Agents
  using branches see 404s until the roll forward; nothing they send
  reaches the live keys. Their branches' rows stay in the shards,
  unread, until a newer release's alarm sweeps them once they expire. A
  slot moved while on the older code leaves its branches behind on the
  source (an older target ignores them), where the newer release's
  alarm sweeps them. During the deploy that adds branches, a Worker on
  the new code may reach a shard still on the old one, which has no
  branch methods: the request fails (a 5xx, nothing written) and the
  agent retries.
- **Rolling back past client ids** (to a release before 0.2.0) with
  Workers OIDC settings stored: the newer release keeps each subject's
  `clientId` in them, which the older one shows in `GET /admin/oidc`
  and refuses in a `PUT` (400, `a subject binding takes only subject,
client, createdAt`). Workers go on authenticating as before. To change
  the settings while on the older code, remove `clientId` from each
  subject of what the `GET` answered before the `PUT`. The binding is
  then matched by its `createdAt`, as that release does, and still is
  after the roll forward.
- **Never rebalance during a deploy or a rollback**, and wait for one in
  progress (`GET /admin/shard-map` shows its moves) to finish first. A
  slot copied from a shard on older code to one on newer code is
  accepted (a column the older code lacks gets its default), but one
  copied the other way carries columns or tables the older code does not
  know: it refuses the rows, and the move stalls until it is aborted or
  both shards run the same code. That cannot be fixed in the older code.
- **Rolling back code** that did not change `exports`: revert the change
  on `main` and deploy the revert by hand (with the flags above), or
  `npx wrangler rollback --name stratadb` (`cf` has no rollback command
  yet; Wrangler stays installed for it). Data written by the newer code stays; that is what
  expand-then-contract is for.

### Old and new code side by side

A deploy does not restart every Durable Object at once. One that is busy
keeps running the old code for up to five minutes (`max_delay`, 300
seconds, from the deploy's `--durable-objects-code-update-mode deferred
--durable-objects-code-update-max-delay 300`), then restarts on the new
code; an idle one starts on the new code at its next request. So for up
to five minutes after `cf deploy` returns, some shards, the Directory and some
coordinators run the old version and the rest the new one, and the
Worker in front of them is already new. That is the window
expand-then-contract is for, and it is why the rules above say to wait
before a rebalance or a promotion: count a deploy as finished five
minutes after it returned (or once the namespaces' Deployments tabs
(under "Dashboard views of the Durable Objects") show no traffic on the old version). In exchange, a coordinator
in the middle of a two-phase commit usually finishes it on the code that
started it instead of leaving it to its recovery alarm. The deferral is
best effort: Cloudflare may still restart an object earlier, which every
object survives (test/shard/eviction.test.ts).

For an urgent fix that must not wait (a correctness or security bug in
a Durable Object), deploy with every object restarted on the new code
at once:

```sh
npx cf deploy --durable-objects-code-update-mode immediate
```

In-flight requests and two-phase commits are cut off; clients retry
with the same idempotency key, and the recovery alarms finish what was
in flight. The flag applies to that one deploy only. Use a whole
`cf deploy`, never a version upload: the `exports` block rejects version
uploads. The flag also works with `npx wrangler rollback --name
stratadb`.

### Tokens

There are two, both secrets of the Worker (set with the first deploy's
`--secrets-file` or `npx wrangler secret put --name stratadb`):

- `API_TOKEN` for applications: key-value, transactions and the ledger.
- `ADMIN_TOKEN` for operators: everything below `/admin` (rebalancing,
  runtime configuration, backups, restores, the audit).

They must differ. To rotate one without cutting clients off, first add
the new value as `API_TOKEN_NEXT` (or `ADMIN_TOKEN_NEXT`) with
`npx wrangler secret put API_TOKEN_NEXT --name stratadb`, so that both
are accepted; move every client to it; then set it as `API_TOKEN` with
`npx wrangler secret put API_TOKEN --name stratadb` and remove the `_NEXT`
secret with `npx wrangler secret delete API_TOKEN_NEXT --name stratadb`.
With OAuth on, then revoke the grants made with the old `API_TOKEN`
(`DELETE /admin/oauth/grants/default`): rotating it does not, and a
hosted MCP client connected with a leaked value keeps its access until
they are revoked.
These stay Wrangler commands because `wrangler secret put` prompts for
the value; `cf workers secrets update` takes it on the command line,
where shell history keeps it. Wrangler does not read
`cloudflare.config.ts`, so always pass `--name`.

**Protect `/admin`.** If the deployment has a custom domain, put a
Cloudflare Access application on `<host>/admin*` (service token for
scripts): a leaked `ADMIN_TOKEN` alone then opens nothing. Every
non-GET admin request is logged as `admin request` with its method and
route, as an audit trail: the route is the path with each name, id and
key prefix replaced by `*` (`/admin/clients/*/suspend`,
`/admin/schemas/*`), so that no key prefix is logged; the `requestId`
ties it to the request's other lines.

**Per-client tokens.** Each application can instead get a data token of its
own, created and revoked without a deploy:

```sh
curl -s -X POST -H "$AUTH" -H 'content-type: application/json' \
  "$URL/admin/clients" -d '{"name":"myapp"}'    # answers the token, once
curl -s -H "$AUTH" "$URL/admin/clients"           # names, creation times, scopes, policies
curl -s -X DELETE -H "$AUTH" "$URL/admin/clients/myapp"
```

The token (`sdb_<name>_...`) is shown only in the response that creates
it; stratadb keeps only its SHA-256 hash. A client token never opens
`/admin`. Give it the narrowest scope that works, for example
`{"name":"shop","scope":{"keys":["{shop:"],"ledger":"none"}}` (the API
reference explains scopes); without one it may use every key and the
ledger, except creating system accounts. Logs and metrics name the client the
token belongs to (`client` in the `request` line, `blob8` in the dataset;
`default` is `API_TOKEN`), with the kind of credential (`credential`,
`blob9`) and an error's code (`errorCode`, `blob10`): see
[Per agent](#per-agent). A revoked token can keep working for up to about
two minutes while Workers' cached copies expire. To rotate a client's
token, create a second client (say `myapp-2`), move the application to it,
then delete the first. Two creations of one name at once usually answer
one token and one `409 client_exists`, but can both answer 201, leaving
only the later token working: list the clients after creating one and
check its `createdAt`.

### An agent misbehaves

An agent (or a leaked token) is writing what it should not: a loop of
refunds, a script deleting keys. Stop it first, look second, put things
back third, and let it go again last.

**1. Suspend it.** One call, admin token only; no deploy, no token
rotation:

```sh
curl -s -X POST -H "$AUTH" -H 'content-type: application/json' \
  "$URL/admin/clients/<name>/suspend" \
  -d '{"reason":"refund loop, ticket 123"}'
# {"client":"<name>","suspended":true,"version":1,"since":...,"until":null,
#  "scope":"all","exact":false,"effectiveBy":...,"drained":true,"inFlight":0,
#  "shards":{"shards":4,"reached":4,"pending":0,"inDoubt":0}}
```

It stops the client whichever credential it uses: its own token, tokens
it minted for sub-agents, OAuth connectors (claude.ai, other MCP
clients), a Worker's OIDC token, MCP tool calls. Before it answers, the
suspension is handed to every shard (`shards`), and each shard refuses
the client's writes itself from then on, whatever path the client is
on. Read the answer:

- `"drained":true`: no write of the client is still running and none
  will land after the answer. Go on to step 2.
- `"drained":false` with `shards.pending` above 0: some shards could not
  be reached; they still have the 10-second check of each Worker isolate,
  and the Directory hands them the suspension again every 10 seconds.
  Send the same call again (it is idempotent) until `pending` is 0.
- `"drained":false` with `shards.inDoubt` above 0: that many parts of
  the client's multi-shard writes (transfers, multi-slot commits) were
  prepared before the suspension and wait for their coordinator: each
  lands if it commits (a commit is never refused or undone) and is
  released if it aborts. Send the call again in a few seconds; they are
  settled within a coordinator's retry.
- `"exact":true` (a client with `writesPerHour` or `exactSuspension: true`
  in its policy): besides, from the answer on, no write of it is admitted
  at its gate, even on a shard the suspension has not reached;
  `drained: false` there may also mean a write admitted before is still
  running (`inFlight`).
- `"exact":false`, `"drained":false`: `effectiveBy` (epoch ms, about 40
  seconds on) is when a write let through on a shard not yet reached has
  surely ended. Should its object become unreachable later, the shards
  that hold the suspension keep refusing its writes, but its reads go
  through until the object is back (the logs say `client gate
unavailable`).

A suspension set by a release before the shards' check (one whose answer
had no `shards`) reaches the shards from the client's object once the
client's next request names it to the object; suspend the client again
to hand it over at once. While a deploy of the release with the shards'
check is rolling out, a write sent by a Worker still on the release
before carries no client for the shards to check: only the gate stops
it, as before, so suspend again once the deploy is done to be sure of
`drained: true`.

Its reads (scope `"all"`) stop within 10 seconds either way. A
suspended client may still release its leases, ack or release queue
items it claimed and revoke tokens it minted, and a change set it
proposed cannot be approved until it is resumed. A change set approved
just before the suspension, whose commit had not been decided, is
released instead of applied (`conflicted`, failure `client_suspended`):
propose and approve it again after resuming if it is wanted. The reason is kept for
operators and never shown to the agent or logged. Variants:

- `"scope":"writes"` stops its writes only, so the agent (or a person
  driving it) can still read what it did.
- `"forSeconds":600` (or `"until":<epoch ms>`) lifts it by itself after
  ten minutes: a cool-off for an agent that is only too eager.

The agent sees 403 `client_suspended` (not retryable) and, on
`GET /whoami`, `suspended: { since, until, scope }`. Only an existing
client can be suspended (404 otherwise). Deleting the client does not
end its suspension (its token may still be accepted for a moment); a
client created again under the name starts without one.

**2. See what it did.** Its activity log lists every write it was
let through, newest first (repeats of the same request without an
`Idempotency-Key` folded into one entry with a `count`): route name, method, status or error code,
time, request id, the agent's own `x-request-id`, and a reference to its
`Idempotency-Key`; never keys or values:

```sh
curl -s -H "$AUTH" "$URL/admin/clients/<name>/activity?limit=100"
curl -s -H "$AUTH" "$URL/admin/clients/<name>/activity?outcome=ok&since=1767225600000"
curl -s -H "$AUTH" "$URL/admin/clients/<name>/activity?route=%2Fledger%2Ftransfers"
curl -s -H "$AUTH" "$URL/admin/oauth/grants?client=<name>"   # its connectors, last used
```

Filter by `route`, `outcome` (`ok`, `failed`, `unknown`), `since`, a
minted token (`token=<id>`, an entry's `tokenId`) or an OAuth grant
(`grant=<id>`, an entry's `grantId`); page with `cursor`. An `unknown` outcome was
admitted but its answer never recorded: it may or may not have been
applied. To see which keys it changed, follow the feed of each prefix
it may write with `by=<name>`
([Who wrote what](api.md#who-wrote-what)); request ids match the
`request` lines of the logs.

**3. Put things back.**

- Key-value writes of the last five minutes: if you have a feed cursor
  from before them (one your application keeps, or the agent took),
  `POST /kv-undo` with that cursor, the prefix and `"by":"<name>"`, with
  a data token that may write there: every key the agent changed goes
  back, in one commit, and none that someone else wrote since
  ([Undo](api.md#key-value)). Dry-run it first
  (`X-Stratadb-Dry-Run: true`).
- Older ones, or without a cursor: restore the keys from a backup
  ([Putting back a few keys](#putting-back-a-few-keys)).
- Ledger transfers are never undone: send each one back as a new
  transfer; its entries name the client. A transfer held for approval
  moved nothing: reject it ([Transfer approvals](#transfer-approvals)).

**4. Decide.** Fix the cause (its prompt, its scope, its budget: give it
the narrowest that works), then let it go:

```sh
curl -s -X POST -H "$AUTH" "$URL/admin/clients/<name>/resume"
```

An exact client's writes are admitted again at once; everything else
within 10 seconds (an isolate that kept the suspended answer goes on
refusing until then). The lifting is handed to the shards too (`shards`
in the answer): a shard it missed (`pending` above 0) refuses the
client's writes until the Directory's alarm reaches it, within about 10
seconds of it being reachable again; send the call again to hurry it. If its token
may have leaked, do not resume it: delete the client instead
(`DELETE /admin/clients/<name>`, which also revokes its OAuth grants and
the tokens it minted) and create a new one. Revoke a single connector
with `DELETE /admin/oauth/grants/<name>/<grant id>`.

## Workers OIDC tokens

A Worker with an [`oidc_tokens`
binding](https://blog.cloudflare.com/oidc-workers-bindings) can call
stratadb with the token it gets from `getToken()` instead of a client
token (a prototype; [API reference](api.md#workers-oidc-tokens-prototype)).
To set one up:

1. Create the client it will act as (`POST /admin/clients`, with the
   narrowest scope), and give the calling Worker an `oidc_tokens` binding
   with an audience for this deployment. Its deploy prints its subject,
   `worker:<WORKER_ID>`.
2. Build the settings from Cloudflare's published keys, keeping the
   bindings already stored:

   ```sh
   curl -s -H "$AUTH" "$URL/admin/oidc" > oidc-current.json
   node scripts/oidc-keys.mjs --account=<ACCOUNT_ID> --audience=<aud> \
     --settings=oidc-current.json > oidc.json
   ```

3. Add `{"subject":"worker:<WORKER_ID>","client":"<name>"}` to
   `subjects` in `oidc.json`, review it, and store it (the client must
   exist; stratadb records its `createdAt` in the binding):

   ```sh
   curl -s -X PUT -H "$AUTH" -H 'content-type: application/json' \
     "$URL/admin/oidc" --data-binary @oidc.json
   ```

stratadb never fetches keys. When Cloudflare rotates them, tokens signed
by the new key are refused, and a warning is logged at most once a minute
per isolate (`an OIDC token is signed by a key that is not pinned`), so
count failed requests, not log lines: run steps 2 and 3 again (without
adding a subject). Keep the client's token until OIDC tokens have worked
through a rotation. `DELETE /admin/oidc` turns OIDC tokens off; deleting a
client revokes the Worker bound to it for good. If a client of the same
name is created later, the old binding does not apply to it: saving the
settings back refuses that binding until you remove it, or remove its
`createdAt` to bind the Worker to the new client.

## Operator console

A web page over the `/admin` API, for seeing the cluster and acting in
an incident without writing curl: `GET /admin/console`. It is off unless
the deployment serves it.

**Turning it on.** Uncomment `ADMIN_CONSOLE: bindings.text("on")` in
`cloudflare.config.ts` and deploy. It is a deploy-time choice on purpose:
no request, not even one with the admin token, can turn it on, and a
deployment that should serve no HTML at all simply leaves it out. Off,
`/admin/console` is routed like any unknown path (401 without a token,
404 with the admin token), as on a release without the console; so a
rollback to such a release just stops serving the page.

**Using it.** Open `https://<host>/admin/console`, paste `ADMIN_TOKEN` and
press Connect. The page itself needs no token and holds no data; every
request it then makes carries the token and goes through the same checks
as curl (rate limit, admin token, read-only mode, the audit log line of
each change). The token is kept in the page's memory only: never in
local or session storage, a cookie, the address or the history; the
input field is cleared at once; Forget token, any 401 and reloading the
page drop it. The token field is a masked text field outside any form,
not a password field, so the browser does not offer to save it in its
password manager; do not save it there yourself. The masking relies on
the CSS property `-webkit-text-security`: a browser without it shows the
pasted token in clear until Connect clears the field. Close the tab when
done. Use it from a browser profile
without extensions you do not trust: an extension that can read every
page can read this one.

- **Overview**: the server's release (`serverVersion`) and deploy id, the
  map version and whether KV has it, each shard's slots and backup (LSN,
  records not yet in R2, age of the last snapshot), slot moves, a
  promotion in progress, tenant placements and the search and push feeds.
  It reads one backup status per shard (8 at a time), so a refresh costs
  the admin client about ten requests plus one per shard against its 600 a
  minute.
- **Clients**: each client's scope and policy, from one request
  (`GET /admin/clients`). Open loads one client: its suspension and
  reason, where its budgets stand, its minted tokens and its last 20
  activity entries (two requests: `GET /admin/clients/<name>` and its
  `activity`). Nothing is read per client until it is opened, and an
  action on the open client re-reads only that client, so the tab costs
  1 request to list and 2 per client opened or acted on, whatever the
  number of clients.
- **Reviews**: change sets waiting, with their diff, transfers waiting
  for approval, and stuck sagas (`GET /admin/sagas?status=stuck`: each
  one's id, client, `stuckReason`, the step it stopped at with the cause,
  and when it last changed), three requests. A saga's Retry and Abandon
  dialogs say when each is safe, as [Stuck sagas](#stuck-sagas) below
  does: a saga stuck in doubt is retried only once you checked that its
  step did not land. Read its keys first; the console does not.
- **Configuration**: the runtime configuration as it is now.

Every action shows the exact request it will send (method, path, body)
and is sent only on Send; the answer is shown in full:

| Action                           | Request                                                                        |
| -------------------------------- | ------------------------------------------------------------------------------ |
| suspend a client                 | `POST /admin/clients/<name>/suspend` `{ scope, reason?, forSeconds? }`         |
| resume a client                  | `POST /admin/clients/<name>/resume`                                            |
| approve or reject a change set   | `POST /admin/changesets/<id>/approve` or `/reject`, `{ note }` if one is given |
| approve or reject a transfer     | `POST /admin/approvals/<id>/approve` or `/reject`                              |
| retry or abandon a stuck saga    | `POST /admin/sagas/<id>/retry` or `/abandon`, `{ note }` if one is given       |
| read-only mode on or off         | `PATCH /admin/config` `{ "readOnly": true }` or `false`                        |
| start slot moves                 | `POST /admin/rebalance` `{ shardCount }`                                       |
| abort slot moves                 | `DELETE /admin/rebalance`                                                      |
| migrate a placement, or abort it | `POST` or `DELETE /admin/placements/<id>/migrate`                              |

Not in the console, on purpose: creating or revoking clients (creating
one answers a token, which would then be on the page), OIDC settings,
schemas, feed prefixes, snapshots, restores, promotions, cluster restores
and putting keys back. They are rare, some cannot be undone, and each has
a procedure in this runbook to follow step by step with curl. The console
shows a promotion in progress, read-only.

**In an incident**: Overview first (is the map published, is a shard's
backlog growing, is a move or promotion stuck); then, for a misbehaving
agent, Clients, Open, Suspend with a reason (see "An agent misbehaves"
above for what `drained` and `effectiveBy` in the answer mean); for
maintenance, Configuration, read-only mode on. It changes `readOnly`
alone, on the configuration as stored (below), so it cannot put back an
older copy of the other settings. Against a release without `PATCH
/admin/config` it answers 405 and changes nothing: use curl.

## Runtime switches

```sh
curl -s -H "$AUTH" "$URL/admin/config"
curl -s -X PUT -H "$AUTH" -H 'content-type: application/json' "$URL/admin/config" \
  -d '{"cacheEnabled":true,"maxStaleSeconds":30,"readOnly":false,"rateLimitEnabled":true,"orphanSweepEnabled":true}'
```

The body replaces the whole configuration. To change some settings
only, `PATCH` them:

```sh
curl -s -X PATCH -H "$AUTH" -H 'content-type: application/json' "$URL/admin/config" \
  -d '{"readOnly":true}'
```

A PATCH reads the configuration from KV directly (not the Worker
isolate's cached copy, nor the defaults a Worker falls back on) and
changes only the settings named. The settings it does not name are
written back as KV shows them at that location, which can be up to
about 60 seconds old (KV's edge cache): after a change made elsewhere,
wait about a minute, or re-read with GET, before patching. KV has no
conditional write, so two changes within that minute can race, the
later one winning. If KV cannot be read, a PATCH changes nothing and
answers 503 `unavailable` (retry); if what is stored is not valid JSON
or not a valid configuration, it changes nothing and answers 503
`misconfigured` (a retry will not help: replace it whole with PUT). Changes take up to about 90
seconds to reach every location (KV's edge cache of 60 seconds plus each
isolate's copy of 30). They are operator conveniences, never a
guarantee: do not rely on `readOnly` to mean "no write is in flight". An
isolate that cannot read KV keeps the configuration it last read, but a
new isolate that never read it uses the defaults, and those have
`readOnly` off: during a KV outage some writes can get through. To be sure
that nothing writes, also stop the callers (revoke or rotate their tokens,
or stop the applications).

| To...                                   | Set                         |
| --------------------------------------- | --------------------------- |
| refuse writes (best effort, see above)  | `readOnly: true`            |
| take the Cache API out of the read path | `cacheEnabled: false`       |
| forbid stale reads                      | `maxStaleSeconds: 0`        |
| stop rate limiting during an incident   | `rateLimitEnabled: false`   |
| stop the orphan sweep (below)           | `orphanSweepEnabled: false` |

The rate limits themselves are in `cloudflare.config.ts` and change with a
deploy: 600 requests per minute per client, the same number of failed
authentications per client address (an IPv6 address counts by its /48
network), and 6,000 per minute
per caller name for calls over a service binding (an application's
`web`, `queue` and `cron` Workers, say). Size the last one at a few times
your busiest caller's busiest minute (a bulk sync, say), and remember that
a caller chooses its own name. If a caller is refused with `rate_limited`, the log line `rate limited`
names it: a caller stuck in a loop is a bug in that application; a
legitimate burst that big means the limit should go up.

## Rebalancing

```sh
curl -s -X POST -H "$AUTH" -H 'content-type: application/json' \
  "$URL/admin/rebalance" -d '{"shardCount":6}'
watch -n 5 "curl -s -H '$AUTH' $URL/admin/shard-map | jq '.moves | length'"
```

Slots move one at a time. While a slot moves, requests for its keys wait
briefly and may answer 503 with `Retry-After`; everything else is
unaffected. Repeating the same request returns the plan in progress; a
rebalance to a different shard count is refused (409) until the first
finishes. Publishing the map to KV during a rebalance is best-effort, so a
KV problem slows routing down but never stops the moves.

Rebalance **before** a shard gets near its limits: 10 GB of storage or
about 1,000 requests per second per Durable Object. `GET
/admin/shards/<name>/backup` shows row counts per table.

**A move is stuck** (the same slot stays in `moves`, and the log shows
`rebalance step failed`): the Directory keeps retrying on its own. Read the
error in the log. The usual cause is a shard that cannot be reached; when it
comes back the move continues. A move in state `live` has not frozen its
slot yet: the slot still serves while it waits. `slot ... has a
multi-slot transaction being decided` is not a fault: a slot does not
freeze while a multi-slot key-value commit holds locks in it, and the next
try a couple of seconds later goes through. If it repeats for minutes, a
transaction is stuck: its coordinator logs `transaction recovery attempt
failed` with the reason. Promotions wait for the same thing.

**Aborting a rebalance** (the target shard is unreachable for good, or
the rebalance was a mistake):

```sh
curl -s -X DELETE -H "$AUTH" "$URL/admin/rebalance"
watch -n 5 "curl -s -H '$AUTH' $URL/admin/shard-map | jq '.moves'"
```

It answers 202 with `{ newlyAborted, aborting, finishing }`. Every move
that has not committed turns `aborting`: the alarm tells its target to
drop the rows copied so far, then lets its source serve the slot again.
Moves already `committed` or `activated` are past the point of no return
and finish normally (`finishing`). The map never changes for an aborted
slot, so Workers keep routing it to its source throughout. Once `moves` is
empty, any rebalance may be asked for again. Aborting is idempotent.

An aborting move whose target cannot be reached retries it, and counts
the attempts in a row that failed, for every aborting move to that shard
(`abortFailures` in `moves`). After 30, over a minute, the aborts to that
shard go on without it: the log says `slot move aborted without its
target` for each, and their sources serve the slots again. That is the case for a target that is gone for good: nothing more
needs doing for the slot. It is safe because an aborted move never told
its target to serve (only committed moves do), and every call of the move
carries a fence that the shards check, so nothing the target still holds
or still receives can make it serve. If the target comes back, it may
still hold the unfinished import of the slot: it never serves it (the map
does not name it, and it refuses requests for the slot with
`slot_migrating`), and the next move of the slot to that shard replaces
it. Until then its rows take storage there. A target that answers but
refuses the abort is not skipped: that is a bug, and the log of
`rebalance step failed` says why.

A target lost **after** its move committed owns the slot: an abort cannot
help, and the slot is unavailable until the shard is back or restored
(see "Backup and restore").

## Tenant placement

A placement puts one key prefix (a tenant) on shards of its own, so that
no other tenant's traffic, storage or searches share a Durable Object
with it ([API](api.md#tenant-placement), design in
[architecture](architecture.md#tenant-placement)).

```sh
# 1. Make it: nothing moves yet. "shards" is 1 to 16.
curl -s -X POST -H "$AUTH" -H 'content-type: application/json' \
  "$URL/admin/placements" -d '{"prefix":"tenant-a/","shards":2}'
# 2. Move its keys there, slot by slot, online.
curl -s -X POST -H "$AUTH" "$URL/admin/placements/1/migrate"
watch -n 5 "curl -s -H '$AUTH' $URL/admin/placements/1 | jq '{state, slotsPlaced, moves}'"
# 3. Check: the audit counts each placed key once, on its placement's shard.
curl -s -H "$AUTH" "$URL/admin/audit" | jq .consistent
```

**Before the first migration**, know the release floor: from the first
`migrate` on, roll back only to a release that has placements. A release
from before placements routes placed keys to the slots' old owners,
which no longer hold them, and reads them as missing (its writes of them
fail: storage refuses them, THREAT-MODEL.md I62); and it knows nothing of
a carve under way: a frozen one keeps refusing its writes of the
placement's keys (500s), a tracking one keeps recording changes that
nothing sends, and its rebalances would trip over both. To roll back
past placements after a migration started, abort every migration first
and wait until no placement move remains and `slotsPlaced` is 0 for
every placement (`GET /admin/placements`); a placement that holds keys
cannot be undone yet. Making a placement without migrating it changes
nothing for an older release.

A migration moves one slot at a time, each in the steps of a slot move
(the same log lines, the same `slot_migrating` answers with
`Retry-After` for the placement's keys of the slot while it is frozen;
the slot's other keys are not affected). It takes about as long as a
rebalance of the placement's share of the data. While it runs, a
rebalance, a promotion and another migration are refused (409); once any
placement holds keys, promotions and cluster restores are refused (409
`promotion_refused`): put keys back with `restore-keys` instead (it
routes each key to its holder, placed or not; restore the placement's
shard for its keys, see "Putting back a few keys"). A rebalance after a
migration moves the slots' other keys and keeps the placement's where
they are.

**What to watch:** `state` goes `created` → `migrating` → `placed`;
`moves` by state; `slotsPlaced` up to 256. A move stuck in one state is
read as in "Rebalancing" (`rebalance step failed` in the log, with the
reason). A frozen move waits for multi-slot transactions of its slot, as
a rebalance does. Placement shards' metrics and logs carry their names,
`placement-<id>-shard-<n>`; their storage is in
`GET /admin/shards/<name>/backup` like any shard's, and they are backed
up, exported, indexed and pushed like the others.

**Aborting a migration:**

```sh
curl -s -X DELETE -H "$AUTH" "$URL/admin/placements/1/migrate"
```

Every move of it that has not committed is undone (its placement shard
drops its copy, the slot's owner serves the keys again); slots already
committed stay placed (`state: "partial"`). Migrating again moves the
rest. A placement none of whose keys have moved can be removed
(`DELETE /admin/placements/1`); moving placed keys back is not supported
yet.

**Residency:** a placement's shards are in the deployment's
jurisdiction, as every Durable Object of it. A tenant that must live in
another jurisdiction needs a deployment of its own.

## Transfers

**A client got 503 on a transfer.** Its outcome is unknown to the client.
The client retries with the same `Idempotency-Key` and gets the real
outcome. Nothing needs doing.

**`pendingHolds` stays above zero.** A cross-shard transfer has prepared
but not finished. Both recovery paths run by themselves: the coordinator's
alarm retries (with backoff: 5 seconds, plus up to a minute) and each shard asks its
coordinator about holds older than 30 seconds. Find the transfer with
`transfer recovery attempt failed` in the logs. A transfer that had not
decided is aborted after 8 failed attempts, releasing its holds. A transfer
that HAD decided is never abandoned and completes as soon as the shard is
reachable.

Transfer ids are unique per account, not globally. Reusing an id for a
transfer between other accounts is accepted on one shard; across shards the
coordinator for that id refuses it as a conflict (while it keeps the first
transfer's record, 24 hours). Clients should treat transfer ids as one
namespace and use a fresh id per transfer.

**The audit reports `unpairedTransfers`.** If `pendingHolds` is also
non-zero, a transfer is between its two commits: run the audit again in a
minute. If `pendingHolds` is zero and transfers remain unpaired, treat it
as data corruption: set `readOnly` (and stop the callers if writes must not
get through at all, as above), keep the audit output, and restore the
affected shards from backup into new shards to compare.

### Transfer approvals

A client whose policy has an `approval` gets 202 `pending_approval` for a
transfer over its threshold: its money is held on both shards, nothing
has moved, and it waits for you (docs/api.md, "Guard rails for agents").

```sh
curl -s -H "authorization: Bearer $ADMIN_TOKEN" "$URL/admin/approvals"
curl -s -X POST -H "authorization: Bearer $ADMIN_TOKEN" \
  "$URL/admin/approvals/<approvalId>/approve"     # or .../reject
```

- Each entry names the transfer, its accounts and amount, the `client`
  that proposed it and its `expiresAt`. Check it with whoever owns the
  agent before approving: the agent cannot approve its own transfer, so
  you are the guard rail.
- `decided: true` means your call took effect; `false` that the approval
  was already decided, or had expired (an approve after the expiry
  expires it). Sending a decision twice is harmless.
- Approved, the transfer commits under its transfer id, once, and the
  agent's retry or `GET /ledger/transfers/<id>` shows `committed`. If a
  shard was unreachable, it shows `approved` or `committing` and the
  coordinator's alarm finishes it.
- Rejected or expired, the holds are released and nothing moves; the
  agent's retries answer 409 `approval_refused` for the next day. A
  rejected transfer is not given back to the client's budget.
- A pending approval keeps its holds, and its shards ask its coordinator
  about them every few seconds, until it is decided: do not leave many
  waiting for their whole `ttlSeconds`. Holds count in the audit's
  `pendingHolds` while they wait.
- The log has `transfer approval decided` (with the decision) and the
  /admin audit line `approval decided`, never the transfer's or the
  account's id, only `transferRef`.

**A budgeted client gets 503 `unavailable` on every write.** Its Budget
object could not be reached, and budgets fail closed. Look for
`client gate unavailable` (and, for a transfer budget, `budget
unavailable`) in the logs; it passes when the object is back. A client
with `exactSuspension: true` fails closed the same way. Any other client
is not refused: its requests go through (its suspension, if any, is not
checked while the object is unreachable and the isolate holds no
answer), and the activity entries of its writes are dropped (`activity
entry not recorded`).

**Cut off a sub-agent** by revoking its token (the client that minted it:
`DELETE /tokens/<id>`) or, for every token a client minted, by deleting
the client (`DELETE /admin/clients/<name>`), which revokes them with it.
A minted token appears in the request log as `tokenId`, beside its
client's name.

### Reviewing change sets

A change set is a group of key-value writes an agent proposes and you
review (docs/api.md, "Change sets"). Nothing is written until you
approve it. A client whose policy has
`requireChangesets: { "prefixes": [...] }` can write under those
prefixes only this way.

```sh
curl -s -H "authorization: Bearer $ADMIN_TOKEN" "$URL/admin/changesets"
curl -s -H "authorization: Bearer $ADMIN_TOKEN" "$URL/admin/changesets/<id>"
curl -s -X POST -H "authorization: Bearer $ADMIN_TOKEN" \
  -H "content-type: application/json" -d '{"note":"ok, ship it"}' \
  "$URL/admin/changesets/<id>/approve"     # or .../reject
```

- **The list.** It shows each pending change set with its `client` and
  `expiresAt`, and a `diff` per key:
  - the version when it was staged;
  - previews of the value then and of the proposed value;
  - `change`: `created`, `updated`, `deleted` or `none`;
  - for a JSON update, the `fields` that change;
  - any `schemaWarnings`.

  `GET /admin/changesets/<id>` adds the staged values in full, as
  `writes`. Read them before approving: you are the review.

- **Approving.** The writes are applied as one commit, and only if no
  key changed since the change set was staged. The answer is the change
  set's outcome:
  - `applied`: the writes are recorded as the proposing client's.
  - `conflicted`: something wrote a key in between, so nothing was
    written. `changed` lists the keys; the agent has to propose again.

  If a shard could not be reached, the change set stays `approved` and
  the coordinator's alarm finishes the commit within a minute or so. It
  never applies twice. Rarely, a change set across slots ends `applied`
  with `failure` `transaction_not_prepared` and some or every version
  `null` (log: `change set applied without its parts' records`): its
  commit was decided, but the record of those parts was gone (purged
  before the coordinator could confirm it, or lost to a restored copy
  rolled back to before its prepare). It is not sent again; read the
  keys whose version is null to check what they hold. Any change set
  ends so, every version `null`, if its commit had no outcome 23 hours
  after the approval: its shard may have applied it and forgotten that
  since.

- **Decisions are final.** `decided: false` means the change set was
  already decided or had expired. An approve at or after `expiresAt`
  expires it instead. Sending a decision twice is harmless.
- **The note.** `note` (up to 1,000 characters) is shown to the agent
  with the outcome. Say why when you reject. The note is never logged.
- **When an approval is refused.**
  - In maintenance mode (`readOnly`), approvals answer 503 `read_only`;
    rejections still work.
  - An approval re-checks the values against the key schemas as they are
    now. A violation answers 422 `schema_violation` and the change set
    stays pending.
  - One an OAuth grant proposed answers 403 `forbidden` while
    `oauthEnabled` is off, and stays pending: turn OAuth on, or reject
    it. If its grant or client is gone, the approval ends it
    `conflicted` instead, OAuth on or off.
- **Limits.** Each coordinator holds at most 64 pending change sets, so
  the pool holds 4,096. Past that, agents get 429 `rate_limited`, so do
  not let them pile up. One left alone expires after its `ttlSeconds`
  (a day by default) and nothing is written.
- **Logs.** The log has `change set decided` (with the decision and the
  outcome), `change set applied` and `change set conflicted`, with only
  `changesetRef`. A key or value never appears.

### Branches

An agent may try changes on a branch first: a private copy-on-write
copy of a key prefix in its scope (docs/api.md, "Branches"). Branch
writes never touch the live keys; a branch reaches you only when the
agent proposes it, as an ordinary change set (above) of at most 16
keys, each conditioned on the live version the branch first wrote over
(or that the agent rebased it on).
There is no operator route for branches themselves, and none is
needed:

- **What you review** is the change set; it carries the proposing
  client as any other. Approving applies it as one commit, or ends it
  `conflicted` if a key moved, exactly as above.
- **Bounds.** A branch holds at most 16 keys of text up to 64 KiB; a
  client at most 8 branches open (or being proposed) per shard, and 64
  with proposed ones, which hold no values (agents get 409
  `branch_full`). There is no limit per shard beyond its clients': at
  the most a client holds 8 × 16 values of 64 KiB, 8 MiB, on one shard,
  so the clients you create bound the total. A branch lives 60 seconds
  to 7 days (a day by default); one being proposed, an hour longer.
  Each shard's alarm deletes expired ones, 64 per run, so none are
  orphaned; on a shard without one due, it costs the alarm one
  statement.
- **They move with their slot, and are not backed up.** A rebalance or
  a placement's migration carries a slot's branches in its frozen pass
  (whole, after the slot's rows). Two moves drop them instead: one to a
  shard still on a release from before branches (during a deploy:
  deploy before rebalancing), and one a Directory from before live
  copies left in its `copying` pass. A promotion or a restore drops them,
  and the agent gets 404 `branch_not_found` and starts again. A
  promotion that drops live branches logs `live branches dropped by a
promotion` (`warn`, with the shard, the slot and `branchesDropped`),
  and the promotion's answer counts them in `branchesDropped` (a count
  this Directory saw; one reset meanwhile undercounts, the log has each).
  A change set a proposal staged stands even if its branch was dropped
  meanwhile. Nothing of a branch is in the change log, R2, the export,
  the search index or the push.
- **Suspension, budgets, maintenance and the kill switch** apply to
  branch writes as to any write; a suspended client's branches just
  wait (or expire).
- **Logs and metrics.** Requests on a branch carry the route names
  `/branches`, `/branches/id`, `/branches/changeset`, `/branches/kv`,
  `/branches/kv/list` and `/branches/batch/get`; a failed sweep logs
  `expired-branch sweep failed`. No key, prefix or value is logged.

### Stuck sagas

A saga is a plan of key-value commits and transfers that an agent hands
over, each step with a compensation (docs/api.md, "Sagas"). The
coordinator runs it to its end: every step applied (`completed`), or the
applied ones undone, newest first (`compensated`). When a step or a
compensation fails 8 times in a row (retried with backoff, over a few
minutes), the saga stops and is `stuck` with `stuckReason: "failing"`.
When a key-value step or compensation is in doubt (sent, its answer
lost) for 23 hours, or a resend of it is refused on a version, it is
`stuck` with `stuckReason: "in_doubt"`: the shard's record of its
idempotency key lasts a day, so the saga can no longer tell, by sending
it again, whether it landed. A step across slots whose coordinator
answers `transaction_not_prepared` (its commit decided, its parts'
records gone) is in doubt the same way. It does nothing more until you act. Its
steps stay as they are: some applied, some undone. The list puts stuck
sagas first.

```sh
curl -s -H "authorization: Bearer $ADMIN_TOKEN" "$URL/admin/sagas?status=stuck"
curl -s -H "authorization: Bearer $ADMIN_TOKEN" "$URL/admin/sagas/<id>"
curl -s -X POST -H "authorization: Bearer $ADMIN_TOKEN" \
  -H "content-type: application/json" -d '{"note":"key restored by hand"}' \
  "$URL/admin/sagas/<id>/retry"          # or .../abandon, .../cancel
```

- **Find what failed.** The step at the saga's `position` has the cause
  in `compensationError` or `error`: its `state` is `compensating` (stuck
  while undoing), `running` (stuck going forward), or `done` with a
  `compensationError` (stuck before its compensation was ever sent, as
  when the client was deleted):
  - `transaction_conflict` or `precondition_failed` on a compensation:
    someone wrote the step's keys after it, and a `restore` would undo
    their write, so it is refused. Decide what the keys should hold, and
    write them yourself or ask the agent's owner.
  - `insufficient_funds` on a refund: the account that was paid has
    spent the money. Fund it, or settle the refund outside the saga.
  - `forbidden` with "no longer stands": the client was deleted. Its
    compensations cannot run as it; settle them by hand.
  - `unavailable`, `overloaded`, `internal`: a shard or coordinator did
    not answer for several minutes. Check the cluster (`/admin/audit`,
    Logs), then retry.
- **In doubt** (`stuckReason: "in_doubt"`): the step (`running`) or the
  compensation (`compensating`) may or may not have landed. Read its
  keys (`keys` or `compensationKeys`, with `GET /kv/<key>` and the
  change feed): did they get the values the step wrote (its plan is in
  the agent's request; the saga shows no values), at a version after
  the saga's `updatedAt`?
  - It did **not** land: **retry**. The step (or compensation) is planned
    again from the keys as they are now, under a new idempotency key: a
    step with conditions checks them again (and fails, so that the saga
    compensates, if they no longer hold); a `restore` reads the values
    to put back afresh.
  - It **did** land, or you cannot tell: **abandon**, and settle the rest
    by hand (compensate the applied steps yourself, or tell the agent's
    owner). Do not retry: a retry runs it a second time.
- **Retry** (`POST /admin/sagas/<id>/retry`) once the cause is fixed: the
  saga goes back to where it stood, with its attempts reset, and runs at
  once. A step it had sent is sent again exactly as before, so nothing is
  applied twice (if it was first sent more than 23 hours ago, the saga is
  stuck in doubt at once instead; see above). If it fails 8 more times,
  it is stuck again.
- **Abandon** (`POST /admin/sagas/<id>/abandon`) when you have settled it
  by hand, or decided to leave things as they are: it ends `abandoned`,
  with your `note`, which the agent sees. Nothing is undone or written.
- **Cancel** (`POST /admin/sagas/<id>/cancel`) stops a running saga that
  should not go on: it compensates what it applied, as an agent's cancel
  does (`cancel: "operator"`).
- **Waiting is not stuck.** A `running` saga with `waiting` is held:
  `approval` (decide the transfer under `/admin/approvals`; a rejection
  fails the step and the saga compensates), `client_suspended` (resume
  the client, or delete it: then its sagas cancel, and their
  compensations are stuck for you), `read_only` (it goes on once
  maintenance mode is off). Waits count no attempt.
- **What runs it.** Each client's sagas live in one pooled coordinator
  (the id names it, `sg_<pool>_...`). Its alarm runs every due saga, so
  a saga survives evictions and deploys. Every step is written as the
  client, through its gate: its activity log shows each one
  (`/sagas/step`, `/sagas/compensate`), and a suspension stops them.
  At most 16 sagas per client are not yet ended (stuck ones count, so a
  client with 16 stuck sagas can start no more: settle them). Ended ones
  are deleted a day later.
- **Restores and promotions.** A shard restored or promoted to an earlier
  point can lose a step a saga recorded as applied. Its `restore`
  compensation is then refused (the key is not at the version the step
  wrote), and the saga is stuck: look at the key, then abandon or retry.
  A transfer step is safe (its id is kept with the ledger, I10).
- **Rolling back the deploy.** A release before sagas leaves them where
  they are: its coordinators do not run them, and `/sagas` answers 404.
  They go on where they stopped once the release with sagas is back.
- **Logs and metrics.** `saga step failed`, `saga stuck` (`warn`),
  `saga step outcome unknown`, `saga resolved` (your retry or abandon)
  and `saga budget not given back`, each with `sagaRef` only; never a
  key, value or account. The data routes' metric names are `/sagas`,
  `/sagas/id` and `/sagas/cancel`.

### Key schemas

A key schema is a JSON Schema for the values under a key prefix
(docs/api.md, "Key schemas"). Every key-value write under the prefix is
checked against it.

```sh
# Try a schema first: violations are reported to writers, nothing is refused.
curl -s -X PUT -H "authorization: Bearer $ADMIN_TOKEN" \
  -H "content-type: application/json" --data @user.schema.json \
  "$URL/admin/schemas/users/?mode=warn"
# Enforce it (replaces the enforced schema and clears the candidate).
curl -s -X PUT -H "authorization: Bearer $ADMIN_TOKEN" \
  -H "content-type: application/json" --data @user.schema.json \
  "$URL/admin/schemas/users/"
curl -s -H "authorization: Bearer $ADMIN_TOKEN" "$URL/admin/schemas"
curl -s -X DELETE -H "authorization: Bearer $ADMIN_TOKEN" \
  "$URL/admin/schemas/users/"      # ?mode=warn drops only the candidate
```

- **Storing a schema.** Only the documented subset of keywords is
  accepted, and anything else is refused with 400 naming the keyword.
  Patterns must avoid backreferences and lookaround. Limits: 64
  prefixes, 16 KiB per schema.
- **Propagation.** Schemas live in Workers KV and reach every location
  within about a minute and a half. Until then, some Workers still
  apply the old schema.
- **Roll out in two steps.** Store a new schema with `?mode=warn` first.
  Writers then get `schemaWarnings` and an `X-Stratadb-Schema-Warnings`
  header but nothing is refused, so agents can fix their values. Then
  store the same schema without a mode to enforce it.
- **Rolling back.** To stop rejecting values, `DELETE` the schema.
- **If KV cannot be read.** A Worker keeps using its last copy of the
  schemas. A Worker that never read them refuses writes with 503
  `unavailable` instead of letting them through unchecked; this shows in
  the log as `key schemas unavailable`.
- **What is not checked.** Undo and `restore-keys` are not checked, so
  data restored from before a schema existed comes back as it was.
- **Logs.** A refused write never logs its key or value.

### Search and change push

Both are off until you set a prefix, and cost nothing until then
(docs/deploying.md, "Enable search" and "Enable change push", says what
to create first; docs/api.md, "Search" and "Change push", what they do).

```sh
# Index a prefix for text search (the whole value), or only some fields.
curl -s -X PUT -H "$AUTH" -H "content-type: application/json" \
  -d '{"text":true}' "$URL/admin/search/notes/"
# Push its changes to the CHANGES_QUEUE binding, values included.
curl -s -X PUT -H "$AUTH" -H "content-type: application/json" \
  -d '{"values":true}' "$URL/admin/push/orders/"
# Where each shard stands.
curl -s -H "$AUTH" "$URL/admin/search"
curl -s -H "$AUTH" "$URL/admin/push"
# Stop: the index's entries are removed; the push stops sending.
curl -s -X DELETE -H "$AUTH" "$URL/admin/search/notes/"
curl -s -X DELETE -H "$AUTH" "$URL/admin/push/orders/"
```

- **Settings reach every shard.** Each answer has `shards`, `synced`
  and `pending`. A shard that did not answer is tried again from the
  Directory's alarm about a minute later, after the alarm's move and
  promotion steps, once and for at most 5 seconds (log `feed settings not
handed to every shard; retrying`); a slot move to it, or a promotion of
  it, waits until it has them. `GET` shows each shard's `version`: all
  should match the answer's.
- **Searches no index covers.** The Directory publishes the search
  prefixes to the `SHARD_MAP` namespace (key `search-prefixes`) before it
  answers; a failure logs `search prefixes publish failed` and is
  harmless: a Worker still serves a newly indexed prefix within 30
  seconds. Setting any search prefix again publishes the record anew.
- **Search progress.** Per shard: `indexedLsn` against `currentLsn` (the
  log records still to index), `rebuilding` (prefixes being built from
  the data), `vectorQueue` (keys waiting to be embedded) and `documents`.
  Agents see the lag of the keys they search in each answer's `index`. A new prefix is
  built from what is there, a few hundred keys per alarm run, so a large
  one takes a while. `search indexing failed` (by the error's name) means
  a run failed and is tried again with backoff, from 15 seconds up to 10
  minutes; with vectors, the usual cause is Workers AI or Vectorize
  refusing (check their limits in the dashboard). `search found change
records missing from the log; rebuilding` is not an error to act on:
  the shard rebuilds its index from the data. `search backlog: the index
trails the change log` (each alarm run, from 10,000 records behind)
  means indexing does not keep up with writes, and holds the log back;
  past 200,000 records the shard stops following the log and rebuilds
  from the data instead (`search index too far behind the log; rebuilding
from the data`), so the log can be trimmed again. Removing a prefix
  deletes its vectors first: the index stays `active` in a shard until
  they are gone.
- **Push progress.** Per shard: `active` (a prefix and the binding are
  both there), `pushedLsn`, `backlogRecords` and `retrying`. `push to the
changes queue failed` means the queue refused a send: the changes are
  kept and sent again with backoff, up to 200,000 records or 256 MiB per
  shard. Past that, `push backlog too large: changes skipped, gap sent`:
  consumers get a `gap` message and read those slots again. Fix the queue
  (its limits, its consumer's backlog) before that point. `push backlog:
changes are not reaching the queue` (each alarm run, from 10,000 records
  behind) means the push trails the log even though its sends succeed.
- **Metrics.** `index1 = 'search'` and `index1 = 'push'` data points,
  `blob2` the outcome (`sent`, `failed`, `skipped`) and `double1` how
  many keys, messages or records:

```sql
SELECT index1 AS feed, blob2 AS outcome, SUM(_sample_interval * double1) AS n
FROM stratadb_requests
WHERE index1 IN ('search', 'push') AND timestamp > NOW() - INTERVAL '1' HOUR
GROUP BY feed, outcome
```

- **Rolling back.** The previous release ignores the feed tables, sends
  nothing and trims the change log without waiting for them; after
  rolling forward again each shard goes on from its cursor, and what was
  trimmed meanwhile shows as a `gap` message (push) or a rebuild from the
  data (search), never as silence. To stop paying for vectors or the queue, delete the prefixes
  first, then the bindings.

## Backup and restore

Each shard ships its change log to R2 about a second after a write. It
takes its first snapshot as soon as it holds data, then one after every
50,000 changes (at most once an hour), and in any case one a week if it has
changed at all.

**One bucket, one deployment.** The first deployment to write to the
bucket claims it: the object `stratadb/deployment` holds its `DEPLOYMENT`.
A deployment that finds another name there writes and deletes nothing in
the bucket: shipping, snapshots, pruning, the sweep's deletes and
large-value uploads fail with `BucketOwnedElsewhere` in the log (a large
value's write answers 500). Give it a bucket of its own. Only when you
mean to hand a bucket to a new deployment, such as one rebuilt under a new
name after the old one is gone for good, overwrite that object with the
new `DEPLOYMENT` (`npx wrangler r2 object put
<bucket>/stratadb/deployment --pipe --remote` with the name on
stdin, which needs no configuration) before the
new deployment writes, and make sure the old one is no longer running.

**Retention.** Every point of the last 30 days can be restored. After each
snapshot the shard deletes what only older restores would need: the
snapshots before the newest one that is more than 30 days old, and the log
before that snapshot's start (`old backup history deleted` in the log says
how much). Because pruning follows snapshots, up to about 37 days are kept,
but only the last 30 days can be restored: a restore to a state that was
replaced more than 30 days ago fails with `backup_incomplete`, whether or
not its log is still there, because the R2 objects of the large values it
held are deleted 32 days after they were replaced. Do not add an
R2 lifecycle rule: it cannot tell which objects a restore still needs.
Superseded values, including applications' sealed secrets, leave R2 with the
history that holds them.

**Do not touch the bucket by hand.** Besides backups it holds live
data: every value over 64 KiB, and every binary value, is an object under
`blobs/`, and the shard holds only a pointer to it. Deleting objects
there, or adding a lifecycle rule, loses current data, not just history.

**The orphan sweep.** A write uploads a large value before its shard
commits it. A write that dies in between, or ends without knowing whether
it applied, leaves an object under `blobs/` that no version references; so
does a promotion, for the values the old shard took in after the copy's
restore point. Every hour a Cron Trigger has the Directory carry on a pass
over `blobs/` (src/directory/orphan-sweep.ts): at most ten pages of 1,000 objects, or
30 seconds, a run, continuing where the last run stopped; a new pass starts
a day after the last one finished. An object is put in a shard's trash
only when it was uploaded more than a day ago and no shard of the map
references it or holds it in its trash; it is then deleted after the same
32-day grace period as a replaced value. Nothing is deleted directly. The
sweep waits while slots move or a copy is being promoted (`outcome`
`waiting_for_moves`) and does nothing in read-only mode or with
`orphanSweepEnabled` off.

```sh
curl -s -H "$AUTH" "$URL/admin/orphan-sweep"          # where it stands
curl -s -X POST -H "$AUTH" "$URL/admin/orphan-sweep"  # run it now (a new pass if none is under way)
```

`orphan sweep run` (every run) and `orphan sweep pass finished` in the log
count objects `scanned`, `young` (under a day old, left alone),
`referenced`, `trashed` and `trashedBytes`; `large values deleted from the
trash` counts what each shard's alarm deletes when grace periods end. A
pass that trashes a large share of what it scans deserves a look before
the grace period runs out: put `orphanSweepEnabled: false` (nothing more
is trashed) and find out why. Trashed objects stay in R2 until their 32
days are over; there is no route that takes one out of the trash, so a
fix has that long to ship.

**Erasing data.** Deleting a key removes it from the shard at once, but
earlier versions stay in the backup history (log segments and snapshots)
until it ages out, after about 30 to 37 days; a large value's object is
deleted about 32 days after it was replaced or deleted, so that restores
in the window still find it. The bytes of a large write that never
committed (see the orphan sweep above) are deleted about 33 to 34 days
after the upload. A request to erase someone's data is
therefore complete after about 37 days. To erase sooner, delete the keys,
take a new snapshot of every shard, and accept that points before it can
no longer be restored for those keys: there is no route that rewrites
history.

The log is larger than the data it describes: changing a value also logs
the old version again (with its value) when it is marked superseded.
Budget R2 storage for roughly twice the volume of writes.

**Check backups are current**

```sh
curl -s -H "$AUTH" "$URL/admin/shards/shard-0/backup" | jq .status
```

`pendingRecords` should be small and `shippedLsn` close to `currentLsn`.
If it lags and the log shows `backup to R2 failed`, R2 is unreachable or
the bucket binding is wrong; writes continue and the backlog is shipped
when R2 is back. Unshipped records stay in the shard and count against its
10 GB, which is why a backlog over 10,000 records is logged as an error.

**Check the export** (only with an `EXPORT` binding; docs/deploying.md,
"Export to Basin"): the same status has `exportActive: true`,
`exportPendingRecords` (`currentLsn - exportedLsn`: the records the
export has still to send or pass over) small and `exportedLsn` close to
`currentLsn`. A
send that fails is logged as `export to the pipeline stream failed` (by the
error's name) and a data point with `blob2 = 'failed'` goes to Analytics
Engine (`index1 = 'export'`); the shard tries again after 15 seconds,
doubling up to 10 minutes. Meanwhile it keeps the records the stream has
not taken, even once R2 has them: past 10,000 such records (not counting
a slot move's imports, which it passes over without sending) it logs
`export backlog: change records are not reaching the stream` on every run,
and while its sends keep failing, past 200,000 records or 256 MiB it
gives them up (`export backlog too large: change records skipped`, with
`fromLsn` and `toLsn`), so that a broken stream cannot fill the shard. A
stream that takes every send is never skipped for: each alarm run exports
up to twice what it ships to R2, and comes back at once while records
remain, so a healthy stream's backlog shrinks on its own however busy
the shard. The records of a skipped range are in the backup's
log segments in R2 (`shards/<shard>/log/`, named by LSN range): to fill
the gap, read them and send the `kv_versions`, `accounts` and `entries`
records to the stream yourself. `export found change records missing from
the log` means records left the log before the export had them (an older
version ran for a while, a rollback): the same range is in R2.

**Take a snapshot now** (before risky maintenance):

```sh
curl -s -X POST -H "$AUTH" "$URL/admin/shards/shard-0/snapshot"
```

Only one snapshot of a shard runs at a time; a second request answers 409.
A restored copy that has not been promoted is not backed up, and answers 400.

**Rebuild a shard from R2** into a new, empty shard name. The source is
not touched:

```sh
curl -s -X POST -H "$AUTH" -H 'content-type: application/json' \
  "$URL/admin/shards/shard-0-restored/restore" -d '{"from":"shard-0"}'
# as of an earlier change (LSN) or time (milliseconds since the epoch):
#   -d '{"from":"shard-0","lsn":123456}'
#   -d '{"from":"shard-0","time":1796000000000}'
curl -s -H "$AUTH" "$URL/admin/shards/shard-0/backup?digest=true" | jq .digest
curl -s -H "$AUTH" "$URL/admin/shards/shard-0-restored/backup?digest=true" | jq .digest
```

Each digest carries the LSN it was taken at (for the copy, the source LSN
it was restored to). Two digests at the same LSN must be equal, so a drill
works on a busy shard too: restore to the LSN of the source's digest. A
digest reads every row of the shard, which serves nothing else meanwhile;
that is why it is only computed when asked for.

A point-in-time restore stops only at the end of a source transaction, so
the copy is always a state the shard was really in. `restoredLsn` in the
report says which LSN that was; it can be a little before the one asked
for. Each shard is restored on its own: restoring several shards to the
same time by hand does not give a cluster-wide consistent cut (a
cross-shard transfer can be on one side of it on one shard and the other
side on the other). To restore the whole cluster, use the cluster restore
below, which makes the cut consistent.

A restore that fails with `backup_incomplete` names what is missing: a log
object, a snapshot part, or log beyond the LSN asked for. Fix the cause
and send the same restore again: a failed restore can be repeated into the
same target from the same source, and starts over. Target names of the
form `shard-<n>` are refused, because the shard map could later hand such
a shard slots.

The rebuilt shard is a copy outside the shard map and receives no traffic.
It is inert: it ships nothing to R2 and does not settle the transfer holds
it restored (doing so would commit or abort them on the live cluster).
Use a restored copy to read back lost data and re-apply it through the
API, or put it into service in place of its source (below).

### Putting a restored copy into service

When a shard's data has gone wrong (a bad deploy, a mistaken bulk delete)
and you have restored a copy from before it happened, the copy can take the
broken shard's place:

```sh
# 1. Restore into a new name, as of a point before the damage.
curl -s -X POST -H "$AUTH" -H 'content-type: application/json' \
  -d '{"from":"shard-2","time":1796000000000}' \
  "$URL/admin/shards/shard-2-restored/restore"
# 2. Look at it: read keys and accounts on it, compare digests.
# 3. Promote it.
curl -s -X POST -H "$AUTH" "$URL/admin/shards/shard-2-restored/promote"
# 4. Check the cluster.
curl -s -H "$AUTH" "$URL/admin/audit?deep=true"
```

Promotion hands **every** slot the source owns to the copy, in one new map
version, and leaves the source owning nothing and holding no rows. Its
steps, each repeated by the Directory until it succeeds: fence the source
(it stops serving), make the copy a live shard, commit the map, delete the
source's rows. The source's slots answer 503 from the fence to the commit,
normally well under a second; clients retry.

The fence is refused on a slot holding a multi-slot transaction's part
that is still being decided, and every source must be fenced before any
copy serves. If that has not happened within 60 seconds (a transaction
whose coordinator cannot be reached, a source out of reach), the
Directory abandons the promotion: every source serves its slots again,
and the request answers 409 `promotion_refused` saying the sources could
not all be fenced. Nothing is lost; send the promotion again once the
transaction is decided or the source answers (`GET /admin/audit` shows the
cluster as it is).

What to know before promoting:

- **Everything the source took in after the restore point is gone** from
  the live data. It is still in the source's backup in R2 (under
  `shards/<source>/`) until retention deletes it, so you can restore a
  second copy to a later point and read it back from there.
  That holds until the source is fenced, also when the request answered 503
  and the promotion is still under way: until then the source goes on
  accepting writes that the copy will not have. To lose none, stop the
  callers before the restore (`readOnly` alone is best effort, see
  Configuration), and let them back in only once `GET /admin/shard-map`
  shows no `promotion`.
- **Cross-shard transfers can be left half done.** A transfer whose leg on
  the source came after the restore point still has its other leg on
  another shard. The deep audit lists such transfers (`unpairedTransfers`,
  and `balanceSum` is off by their amounts). Put one right by sending the
  same transfer again (same id, accounts and amount) once its coordinator
  has forgotten it (more than a day after it finished; before that the
  resend is answered as a replay and does nothing): the applied leg answers "already applied", the missing
  leg is prepared and committed, exactly once. If a rebalance has put both
  accounts on one shard since, the resend is applied there at once,
  whether or not the coordinator still remembers the transfer: the missing
  leg alone is applied, exactly once. If the missing leg is the
  debit and the account no longer holds the amount (or a credit would pass
  its balance limit), that leg is refused; since the other leg is applied,
  the coordinator commits anyway and records the leg as lost again
  (logged as `transfer committed with a leg lost to a restore`): nothing
  moves, and the transfer stays unpaired. So check the debited account's
  balance first and, if it is short, fund it (a transfer in from a system
  account, under a new id, booked as the correction it is) before
  resending. Do not reverse the applied
  leg with a transfer under a new id: a later resend of the original id
  by its client would then apply the missing leg as well, moving the
  money twice. Transfers that were prepared before the restore
  point and decided after it are settled by the copy itself: it asks their
  coordinator, or, once the coordinator has forgotten the transfer (a day
  after it finished), looks for the other leg in its account's ledger and
  commits only if that leg committed. A hold on the copy from an earlier,
  aborted attempt of a transfer whose id was then sent again with the same
  parameters takes the decision of the attempt that followed, and the
  coordinator commits it as that attempt's leg. A transfer sent again
  after its coordinator forgot it adopts such a hold; if that attempt is
  aborted (given up while the other shard is unreachable), the hold goes
  back to the earlier attempt and is settled from the other leg's ledger.
  The copy never drops a hold it restored on an abort message alone (a
  late one may be about an attempt that a later one superseded): the
  hold is settled by the in-doubt check, which asks the coordinator.
  A transfer decided after the restore point whose leg on the source was
  prepared after it too is committed without that leg (logged as
  `transfer committed with a leg lost to a restore`, the record's
  `failure` is `transfer_not_prepared`); it shows in `unpairedTransfers`,
  and that leg is never applied later by that attempt: neither by the
  in-doubt check nor by a late copy of its prepare and commit (the commit
  leaves a tombstone on the shard, kept for a week, that refuses the
  prepare). Sending the transfer again, as above, applies it.
- **Promote promptly after restoring.** A copy waiting to be promoted is
  not a live shard, so its source does not keep large values for it: the
  R2 object of a large value is deleted 32 days after the version that
  referred to it was replaced. So promotion is refused (409
  `promotion_refused`, "replaced on its source more than 30 days ago")
  once the state the copy holds was replaced on its source 30 days ago or
  more; the restore itself is refused past the same bound. The time
  counts from the source's first change after the restore point, not from
  the restore: a copy restored to a point 25 days back has 5 days left.
  `GET /admin/shards/<copy>/backup` shows it as `restoredReplacedAt`
  (milliseconds). A copy refused for this, or one restored by a version of
  stratadb from before it recorded the time (`restoredReplacedAt: null`,
  "restore it again"), is discarded and restored again
  (`DELETE /admin/shards/<copy>/restore`, then restore), to a later point
  if the first is too old. A promotion that started in time may still
  finish for a day past the bound; after that it is abandoned (the source
  serves its slots again).
- Promotion is refused while slots are being moved, and a rebalance is
  refused while a promotion runs. It is also refused when a slot the
  source owns now moved onto it after the restore point: the copy has no
  data for it. Restore to a later point.
- No version is issued twice: the copy's commit numbers start above the
  source's last ones, so cached values and clients' ETags stay right.
  Reads `?snapshot=` an older number answer 410.
- The copy keeps its name (here `shard-2-restored`) and backs up under it
  from the start, beginning with a snapshot taken at once. The restore
  drill picks it up from the map. A later `POST /admin/rebalance` moves its
  slots back onto `shard-<n>` names like any other slot move.
- If the request fails part way, send it again: it resumes. The Directory's
  alarm also carries it on by itself. `GET /admin/shard-map` shows a
  promotion in progress under `promotion`. The copy cannot be discarded
  while it is in progress (400). Should the copy be gone anyway before it
  took over, or restored again from another point, the promotion is
  abandoned (409 `promotion_refused`) and the source serves its slots
  again. For a cluster promotion every copy is checked before the first
  takes over; a copy lost after that leaves the promotion waiting (logged
  as `promotion stuck`) until that copy is restored again as planned. The
  same goes for a copy that took over while the Directory was abandoning
  the promotion (logged as `promotion not abandoned: a copy took over
meanwhile`): the promotion carries on, and the other copies take over
  as well once the missing one is restored as planned.

### Putting back a few keys

Most mistakes are smaller than a shard: a script deleted the wrong keys,
a bad deploy overwrote some values. Restore the shard that holds them
into a copy as of just before the mistake, check it, then copy the keys
back into the live cluster. Nothing else in the live cluster changes.

```bash
# 1. A copy of the shard as of just before the mistake.
curl -s -X POST -H "$AUTH" "$URL/admin/shards/shard-3-fix/restore" \
  -d '{"from": "shard-3", "time": 1767225600000}'

# 2. See what would change, then do it. Named keys (up to 100)...
curl -s -X POST -H "$AUTH" "$URL/admin/restore-keys" \
  -d '{"from": "shard-3-fix", "keys": ["cart:42", "cart:43"], "dryRun": true}'
curl -s -X POST -H "$AUTH" "$URL/admin/restore-keys" \
  -d '{"from": "shard-3-fix", "keys": ["cart:42", "cart:43"]}'

# ...or everything under a tag, a page at a time (send `next` as `after`).
curl -s -X POST -H "$AUTH" "$URL/admin/restore-keys" \
  -d '{"from": "shard-3-fix", "prefix": "{user:42}:"}'

# 3. Throw the copy away.
curl -s -X DELETE -H "$AUTH" "$URL/admin/shards/shard-3-fix/restore"
```

Each key is written as a new version through the normal write path, so
it is logged, backed up and seen by the cache like any write. A key the
copy has gets the copy's value and remaining time-to-live (a large value
is copied to a new object); a key the copy lacks is deleted. With a
prefix, live keys in the same range that the copy lacks are deleted
too, so the tag ends up exactly as the copy has it. A key whose slot the
copy does not hold is skipped and listed as such: restore the shard that
owned it at that time.

Under a tenant placement, restore the shard that holds the keys now: for
keys the placement holds (its slot is placed, `GET /admin/placements`),
a copy of the placement's shard (`placement-<id>-shard-<n>`); for every
other key, including the keys of a placed slot outside the placement's
prefix, a copy of the slot's shard. A copy holds its slots whole (a
carve's split of a slot is not restored with it), so a copy of the other
shard would read the keys as absent and delete them: restore-keys
refuses such a request whole (400 `invalid_request`), before it reads or
changes anything. A point in time before the migration placed the slot
cannot be restored into its placement this way: the placement's shard
had not got the keys yet, and the slot's shard no longer holds them. A large value older than the grace period (32
days) has no bytes left and is skipped too. A `prefix` and an `after`
are checked as `GET /kv` checks them (no longer than a key; `after` a
valid key or empty), and the body may carry 100 keys of the longest
length.

### Restoring the whole cluster to one point in time

For damage that spans shards (a bad deploy that corrupted data
everywhere, a mistaken bulk change), restore every shard as of one time,
check the result, and put it into service in one step:

```sh
# 1. Restore every shard in the map into <shard>-<suffix>, as of a time.
curl -s -X POST -H "$AUTH" -H 'content-type: application/json' \
  -d '{"suffix":"before-incident","time":1796000000000}' \
  "$URL/admin/cluster-restore" | jq .
# 2. Look at the copies (keys, accounts, digests) under their names.
# 3. Put them into service, every slot at once.
curl -s -X POST -H "$AUTH" -H 'content-type: application/json' \
  -d '{"suffix":"before-incident"}' "$URL/admin/cluster-restore/promote"
# Or throw them away:
curl -s -X DELETE -H "$AUTH" "$URL/admin/cluster-restore?suffix=before-incident"
```

Step 1 runs inside the request and can take a while for a large cluster
(each shard is rebuilt from R2); use a client timeout of several minutes.
If the request is cut off, run it again with the same suffix after
deleting the copies.

Step 1 touches no live shard. It restores each shard, then makes the set
consistent (`src/operator/cluster-restore.ts`):

- A slot that was moving at that time is in two copies, complete in its
  source's and partial in its target's; each copy keeps only the slots it
  was authoritative for. Every slot must end up in exactly one copy.
- Each copy stops at the last transaction its own shard stamped at or
  before that time, and shard clocks can disagree a little. So a copy can
  stop just before the prepare of a transfer, or of a multi-slot key-value
  transaction, that another copy already shows committed. Such a copy is
  replayed a little further along its own log, to just past that prepare,
  and this repeats until no transfer or transaction is cut in two
  (`advanced` lists the copies moved, with the LSNs they moved between).
  A copy is moved at most 60 seconds past the time, by its own clock.
- A cross-shard transfer caught between its two commits is finished: a
  hold whose other leg had committed is committed (`holds.committed`), and
  a transfer that had committed on neither side is dropped on both
  (`holds.aborted`).
- Then it audits the copies as one ledger: balances sum to zero, no hold
  is left, every transfer has both legs.

The report says `consistent`. When false, `unpairedTransfers` lists
transfers committed on one copy and absent from every other, even after
advancing copies: a leg whose other side is not in any log within a
minute of the time (clocks off by more than that, or a ledger damaged
by hand). Discard the copies and restore to another time. Promotion
re-runs the audit and refuses (409) unless it passes.

Step 3 fences every live shard, makes every copy live, and commits one map
that hands each slot to its copy; then the old shards delete their rows.
Every slot answers 503 for that moment, normally well under a second. As
with a single promotion: everything after the restore point is gone from
the live data (still in the old shards' backups under their names until
retention deletes it), versions are never issued twice, the copies back
up under their own names from the start, and a request that fails part
way is resumed by sending it again.

What to know:

- The shards in the map now must be the ones that held the data at that
  time. A restore to before the last rebalance that added or removed
  shards, or before a promotion, is refused with `promotion_refused`.
- A suffix is used once: restoring again under the same suffix answers
  `restore_target_not_empty` until those copies are discarded.
- Transfer coordinators are not restored. A client that retries, after
  the promotion, a transfer it sent after the restore point gets the
  outcome the coordinator remembers (for example "committed") although
  the restored ledger does not have it. Tell clients to treat everything
  after the restore point as not done and to use new transfer ids.
- Refused while slots are moving or another promotion runs.

**Run a restore drill regularly.** A backup that has never been restored is
a hope, not a backup. Nothing runs the drill for you: run it by hand, for
every shard, once a month or so, at a quiet time:

```sh
DRILL_URL=$URL DRILL_ADMIN_TOKEN=... node scripts/restore-drill.mjs
```

For each shard it takes a digest of the live shard, waits until R2 has the
log up to that LSN, restores into `drill-<shard>-<run>` as of that LSN,
compares the two digests, and deletes the copy. It writes nothing to a live
shard; each digest briefly holds up that shard's traffic. A `FAIL` line
names the shard and the tables that differ.

**Delete a restored copy** when you are done with it (a drill does this
itself):

```sh
curl -s -X DELETE -H "$AUTH" "$URL/admin/shards/shard-0-restored/restore"
```

Only restored copies can be deleted this way; live shards refuse.

### Platform point-in-time recovery

Cloudflare keeps 30 days of history for every SQLite Durable Object and can
rewind one in place. stratadb deliberately offers no route for it, because
rewinding one shard of a running cluster breaks things the rest of the
system relies on:

- the shard gets back ownership of slots that have since moved, so a key
  becomes writable on two shards;
- it reuses change-log numbers that are already in R2 with other contents,
  so restores from R2 mix two histories;
- it reuses version numbers that the read cache trusts, so cached reads can
  return old values.

Prefer restoring from R2 into a new shard and re-applying what was lost. A
safe in-place rewind would need the shard fenced off (removed from the map),
its slots reconciled with the Directory, and a new epoch for its log and
version numbers. That tool does not exist yet.

## Load testing

**Never load-test a deployment with real data.** The load test writes
accounts that can never be removed.

To measure a real deployment, deploy the current code by hand as a
separate, throwaway Worker with its own empty Durable Objects, KV
namespaces and R2 bucket. Do it from a separate checkout whose
`cloudflare.config.ts` has a different `worker.name` and `env.DEPLOYMENT`
(such as `stratadb-loadtest`), a different `env.BACKUPS` bucket and
`env.METRICS` dataset, rate limit `namespace`s no other Worker uses and limits too high to trip (all the
load comes from one machine). Never only `--name`: the bucket name and the
rate limit counters would still be the real deployment's. Then:

```sh
LOAD_URL=https://stratadb-loadtest.<your-subdomain>.workers.dev \
LOAD_API_TOKEN=... LOAD_ADMIN_TOKEN=... \
LOAD_CONFIRM=stratadb-loadtest.<your-subdomain>.workers.dev \
node scripts/load.mjs --duration=60 --concurrency=32 --accounts=40 \
  --budget=kv-read:p99:250,kv-write:p99:300,kv-list:p99:400,kv-batch:p99:500,kv-commit-2pc:p99:700,transfer-local:p99:250,transfer-2pc:p50:320,transfer-2pc:p99:650
```

It fails when a latency budget is broken, which makes it a **performance
regression check** before a deploy. The budgets in that command are about
twice what was measured with 32 clients after the coordinators were pooled:

| Operation        | Measured p50 / p99 | Budget                 |
| ---------------- | ------------------ | ---------------------- |
| `kv-read`        | 50 / 118 ms        | p99 250 ms             |
| `kv-write`       | 48 / 133 ms        | p99 300 ms             |
| `transfer-local` | 46 / 122 ms        | p99 250 ms             |
| `transfer-2pc`   | 158 / 312 ms       | p50 320 ms, p99 650 ms |

Pooling cut `transfer-2pc` from p50 307 ms / p99 456 ms, with
`transfer-2pc` throughput up from 60 to 77 per second. When a change
legitimately moves a number, update this table in the same commit, and
say why.

Numbers from workers.dev err on the slow side: the read cache stores
nothing there, so every read goes to a shard.

Afterwards delete the throwaway Worker and its resources by hand:
`npx cf workers delete <worker>`, then its two KV namespaces
(`npx cf kv namespaces list`, then `npx cf kv namespaces delete <id>`)
and its bucket (empty it, then `npx cf r2 buckets delete <name>`). Check every name twice before
deleting: nothing stops these commands from deleting the real
deployment's.

Locally, against `npm run dev`:

```sh
LOAD_URL=http://localhost:8787 \
LOAD_API_TOKEN=<API_TOKEN> \
LOAD_ADMIN_TOKEN=<ADMIN_TOKEN> \
node scripts/load.mjs --duration=60 --concurrency=32
```

For any host other than localhost the script refuses to start unless
`LOAD_CONFIRM` is set to that host name. Locally, turn `rateLimitEnabled`
off for the run (one client hits 600 requests a minute at once), and back
on afterwards.

## README tour

`scripts/readme-tour.mjs` runs every README tour and operator command,
exactly as written, and checks each answer. It writes data and rebalances,
so run it against `npm run dev` or a throwaway deployment (as for the load
test), never a deployment with real data; for any host but a local one,
`TOUR_CONFIRM` must repeat the host name:

```sh
TOUR_URL=http://localhost:8787 TOUR_TOKEN=<API_TOKEN> \
TOUR_ADMIN_TOKEN=<ADMIN_TOKEN> node scripts/readme-tour.mjs
```

A failure means a newcomer would hit the same problem: fix the guide or
the README, not the tour.

## Limits

| Limit                            | Value                  | Where                      |
| -------------------------------- | ---------------------- | -------------------------- |
| Key size                         | 512 bytes              | `src/core/validation.ts`   |
| Value size, in the shard         | 65,536 bytes           | `src/core/validation.ts`   |
| Value size, in R2                | 25 MiB                 | `src/kv/large-values.ts`   |
| Time-to-live                     | 1 second to 10 years   | `src/routes/kv.ts`         |
| Keys per batch read              | 100                    | `src/routes/batch.ts`      |
| Keys per listing page            | 1,000                  | `src/kv/kv.ts`             |
| Account and transfer id          | 128 characters         | `src/core/validation.ts`   |
| One transfer                     | 10^12 minor units      | `src/core/validation.ts`   |
| An account balance               | 4 x 10^15 minor units  | `src/core/validation.ts`   |
| Keys per transaction             | 64 read, 16 written    | `src/kv/kv.ts`             |
| Snapshot (old version) retention | 5 minutes              | `src/kv/kv.ts`             |
| Idempotency key retention        | 24 hours (client keys) | `src/kv/kv.ts`             |
| Shards                           | 64                     | `src/cluster/shard-map.ts` |
| Requests per client              | 600 per minute         | `cloudflare.config.ts`     |
| Deep audit                       | 200,000 ledger entries | `src/operator/audit.ts`    |

## Known gaps

- No safe in-place point-in-time recovery (see above).
- A batch read or listing is one snapshot per slot, not one snapshot of
  the whole cluster (it never shows part of a multi-slot transaction
  without the rest, though).
- A promoted copy holding a prepared part of a multi-slot transaction
  that committed elsewhere commits it when it asks the coordinator, for
  as long as the coordinator remembers the transaction (a month after its
  record is purged, as long as backups are kept); a copy restored to a
  point older than that aborts it. As with holds, the copy never drops a
  part it restored on an abort message alone: the in-doubt check settles
  it. The deep audit does not see key-value
  data; compare the copy's keys with the source's backup after a
  promotion. Remembering them costs storage on the coordinators: one row
  (`kv_committed`: the transaction id, its fingerprint and its slots,
  about 150 bytes) per multi-slot commit of the last 30 days, spread over
  the coordinator pool. At 100 multi-slot commits a second that is about
  260 million rows, some 40 GB in all; size the pool, or keep multi-slot
  commits rarer, accordingly. Each coordinator's alarm forgets them as
  they expire, also when it has no transaction left.
