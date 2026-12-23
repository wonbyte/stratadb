# AGENTS.md

How to work in this repository: for coding agents, and for anyone who
wants the essentials on one page. [CONTRIBUTING.md](CONTRIBUTING.md),
[THREAT-MODEL.md](THREAT-MODEL.md) and [docs/](docs/architecture.md)
have the detail.

## What this is

stratadb is a sharded, transactional key-value store and double-entry
ledger on Cloudflare: one Worker (`src/index.ts`) in front of three kinds
of SQLite Durable Objects (the **Shard**, which owns data; the
**Directory**, which owns the shard map and slot moves; the
**Coordinator**, which runs two-phase commits), with Workers KV (shard map
hint, runtime config, client token hashes), R2 (backups, large values),
Analytics Engine (metrics) and the Cache API (read cache).

This repository runs no deployment. Operators deploy it by hand to their
own accounts with Cloudflare's `cf` CLI (`cloudflare.config.ts` is the
configuration; Wrangler stays for secrets, `wrangler tail` and
rollbacks, and is what `cf` bundles with). GitHub Actions only builds and tests (`ci.yml`, and
the nightly rollback check, `rollback.yml`, and the slow proofs, `proofs.yml`) and publishes the client to npm (`client.yml`).

## Commands

```sh
npm ci                     # install exactly package-lock.json, no install scripts (.npmrc)
npm run check              # the gate; must pass before every commit
npx vitest run test/core/retry.test.ts                  # one test file
npx vitest run test/core/retry.test.ts -t "overloaded"  # tests whose name matches
npm run sim -- --seeds 20 --from 1   # the cluster simulation, more seeds (3 run in the check)
npm run sim -- --from 42 --seeds 1   # replay one failing seed (the failure prints this line)
scripts/spock.sh                                   # specs formatted, every model, the quicker proofs, then the recorded traces
npm run proofs -- transfer                         # one slow proof of specs/proofs/ (all of them without a name; not in the check)
scripts/spock.sh check specs/transfer.spock --model fixed   # one model
scripts/spock.sh fmt specs                         # format the specs
npm run compat             # this client against the oldest supported server
node scripts/agent-eval.mjs  # the agent evaluation's scorecard, per error code
scripts/semguard.sh check  # the security rules, the warning ratchet, the fixture
scripts/semguard.sh baseline  # after fixing warnings: the ratchet asks for it; refused while a rule denies
SEMGUARD=$(scripts/tool.sh semguard) node scripts/semguard-fixture.mjs --update
                           # rewrite .semguard/fixture/expected.txt after a rule change
scripts/semguard.sh query '<datalog>'      # try a query
scripts/semguard.sh facts --file src/x.ts  # what the rules see in a file
npm run types              # after any change to cloudflare.config.ts
npm run rollback           # the previous release on the new code's storage, and back (not in check)
npm run rollback -- --bases 5     # against each of the last 5 merges (nightly: rollback.yml)
npm run rollback -- --self-test   # the rollback check failing on a broken migration, as it must
npx vitest run test/routes/cost-budgets.test.ts   # per-request costs; prints the table to copy
npm run format             # prettier --write .
npm run docs               # build the docs site into site/
npm run console            # rebuild src/routes/console-page.ts after editing operator-console/
npm run test:console       # the operator console in Chromium (not in the check; its own CI job)
npm run dev                # local Worker on http://localhost:8787 (creates .dev.vars if missing)
npm run setup              # before a first deploy: checks, tokens file, next commands
```

`npm run check` runs, in order, stopping at the first failure:
`cf workers types` (regenerates `.cloudflare/types/index.d.ts`) → `tsc` (Worker, `test/`, `client/`, `examples/queue-consumer/`, `operator-console/`) →
`scripts/build-console.mjs --check` (the console's built page is up to date) →
`prettier --check .` → docs build (`scripts/build-docs.mjs`, every link
checked) → `npm run semguard` → `npm run spock` → `vitest run` (last,
and the slowest). semguard and spock are pinned, checksummed release
binaries that `scripts/tool.sh` downloads into `node_modules/.cache` on
first use.

To find a `cf` command, run `npx cf cli search "<the task>"`; for the
platform docs, `npx cf docs search "<question>"`. Keep both queries
anonymous: the action and resource type only, never a name, domain, id
or token. Run `cf` and Wrangler with `CF_SEND_TELEMETRY=false` and
`WRANGLER_SEND_METRICS=false`, as CI does.

## Repository map

`src/` is grouped by component, and each folder imports only the folders
before it in this order: `core/`, `slots/`, `cluster/`, `ledger/`, `kv/`,
`backup/`, `coordinator/`, `shard/`, `directory/`, `budget/`, `worker/`,
`operator/`, `routes/`; `src/index.ts` imports them all. A cycle between folders is
reported by semguard (`structure/no-module-cycles`).

A request's path:

- `src/index.ts` `route`: `/health` without credentials (the version
  only: `src/core/version.ts` holds `SERVER_VERSION` and
  `SERVER_FEATURES`, which `/whoami` lists); otherwise
  `enforceRateLimit` (`src/worker/rate-limit.ts`), `requireBearerToken`
  (`src/worker/auth.ts`, client tokens and their `policy` in
  `src/worker/clients.ts`, tokens a client minted in
  `src/worker/delegation.ts`, OIDC tokens in `src/worker/oidc.ts`) and `refuseWritesWhenReadOnly` (runtime
  config, `src/core/config.ts`), then the route modules.
- `src/routes/`: `data.ts` (`handleData`: the data routing, and
  `refuseWritesWhenReadOnly`), `kv.ts`, `batch.ts`, `transactions.ts`,
  `ledger.ts`, `undo.ts` (`POST /kv-undo`), `leases.ts`, `queues.ts`,
  `tokens.ts` (`/tokens`, minted tokens), `whoami.ts`, `activity.ts`
  (`GET /me/activity`), `changesets.ts` (`/changesets`; the field diff a
  reviewer reads from `src/core/json-diff.ts`), `schemas.ts`
  (`GET /schemas`; the key schemas are kept and enforced in
  `src/worker/schemas.ts`, over `src/core/json-schema.ts` and
  `src/core/safe-regex.ts`), `sagas.ts`
  (`/sagas`: a plan checked, its budget reserved, handed to a
  coordinator), `search.ts` (`POST /search`; a search no index covers is refused from
  `src/worker/search-coverage.ts`), `branches.ts` (`/branches`, and
  key-value requests on a branch under `/branches/<id>/`; `routeData`
  refuses the `X-Stratadb-Branch` header of an earlier design) (data); `mcp.ts`
  (`POST /mcp`, an MCP server whose tools are
  in-process requests to `handleData`: semguard
  `mcp-reaches-data-routes-only`; the tools in `mcp-tools.ts`, over
  `mcp-tool-kit.ts` (their types, argument schemas and the checker,
  the helpers their requests are built with); its resources in
  `mcp-resources.ts`, prompts in `mcp-prompts.ts`); `console.ts` (`GET /admin/console`, the
  operator console's static page, opt-in by the `ADMIN_CONSOLE` variable,
  routed before the token check after the rate limit; its page is
  `console-page.ts`, generated from `operator-console/`); `oauth.ts` (the OAuth endpoints for MCP
  clients, opt-in by `oauthEnabled`, the one routed before the token
  check besides /health; records in `src/worker/oauth.ts`, kept in the
  client's Budget object by `src/budget/oauth-records.ts`); `admin.ts`,
  `backup.ts` (`/admin`, admin token only). Helpers:
  `src/worker/http.ts` (`dispatch`, bounded body reads, `errorResponse`),
  `src/core/validation.ts` (path and body validators), `src/worker/scope.ts`
  (a token's key and ledger scope), `src/worker/dry-run.ts` (the
  `X-Stratadb-Dry-Run` header: which routes take it). A dry run runs the
  real write body inside `ShardBase.rehearse` and rolls it back (semguard
  `dry-runs-write-nothing`).
- `src/cluster/`: `router.ts` (shard map cache, `callOwner` /
  `callSharedOwner`: Shard RPC with retries, `src/core/retry.ts`),
  `residency.ts` (every Durable Object stub, in the jurisdiction;
  the `JURISDICTION` setting read in `src/core/jurisdiction.ts`),
  `shard-map.ts`. `src/kv/read-cache.ts` (Cache API);
  `src/kv/large-values.ts` (R2 objects of large values;
  `src/core/bucket-owner.ts` checks the bucket is this deployment's).
  `src/env.d.ts` types what `cf workers types` cannot infer.

Inside the Durable Objects:

- Shard (`src/shard/shard.ts`, the class bound, with the alarm; it
  extends, one area per file and in this order, `feed-rpcs.ts`,
  `coordination-rpcs.ts` (leases and queues), `promotion-rpcs.ts`,
  `backup-rpcs.ts`, `placement-rpcs.ts`, `slot-rpcs.ts`,
  `branch-rpcs.ts`, `data-rpcs.ts` and `base.ts` (storage, write path,
  alarm scheduling), so the RPC surface stays one;
  `schema.ts` (its migrations), `promotion.ts`, `slot-data.ts`,
  `slot-moves.ts`, `placement-carve.ts` beside it: promotion, slot copies
  and moves, a tenant placement's carve of a slot): `src/kv/kv.ts` (MVCC key-value), `src/kv/txn.ts` (multi-slot
  transaction parts), `src/kv/leases.ts` and `src/kv/queues.ts` (leases
  with fencing tokens, work queues; `src/kv/keyed.ts` their shared slot
  counter and idempotency records), `src/kv/branches.ts` (an agent's
  copy-on-write branches of a prefix; their RPCs in
  `branch-rpcs.ts`), `src/ledger/ledger.ts` and `src/ledger/holds.ts`
  (ledger, transfer legs), `src/slots/ownership.ts` (slot ownership) and
  `src/slots/partition.ts` (key to slot), `src/backup/changelog.ts` and
  `src/backup/backup.ts` (change log, R2 backups, restore),
  `src/backup/export.ts` (the opt-in export to a Basin Pipelines stream),
  `src/backup/search-index.ts` and `src/backup/push.ts` (the opt-in
  search index and change push, run from the alarm by
  `src/shard/feed-rpcs.ts`; settings in `src/backup/feeds.ts`, kept by the
  Directory in `src/directory/feeds.ts`; their bindings only in
  `src/backup/feed-bindings.ts`), `src/core/migrations.ts`, `src/core/digest.ts`.
- Coordinators: `src/coordinator/coordinator.ts` (the class bound, with
  the alarm and its schema; it extends, one area per file,
  `approvals.ts` (transfers waiting for an operator's approval, the
  pool object's index) and `transfers.ts` (transfers' two-phase commit
  and its recovery), so the RPC surface stays one) and
  `src/coordinator/kv-commits.ts` (multi-slot key-value commits, run
  inside it), `src/coordinator/changesets.ts` (change sets),
  `src/coordinator/sagas.ts` (sagas: steps run to completion or
  compensated, driven by the alarm; the engine `SagaEngine` extends
  `saga-sends.ts` (a step sent through the client's gate) and
  `saga-store.ts` (the tables, rows and bookkeeping); what a saga is,
  its plan, states, views and limits, in `saga-types.ts`; whether the
  credential that started one still stands in
  `src/core/credentials.ts`) and
  `src/coordinator/gate.ts` (the client's gate for both engines' own
  writes). Their pooled ids (`<prefix>_<pool>_<hex>`) are made and read in
  `src/core/ids.ts`; their limits, which the MCP tools' schemas state, in
  `src/core/limits.ts`.
- Directory (`src/directory/directory.ts`, the class bound; it extends,
  one area per file, `suspensions.ts` (client suspensions, handed to
  every shard; its tables in `suspensions-store.ts`), `feeds.ts` (its
  tables in `feeds-store.ts`), `placements.ts` (tenant placements and
  their migrations), `promotions.ts` (promotion), `moves.ts`
  (rebalancing, slot moves) and `store.ts` (tables, the map, KV publish,
  shard calls), so the RPC surface stays one): the orphan sweep
  (`src/directory/orphan-sweep.ts`) and the alarm.
- Budget (`src/budget/budget.ts`): a client's write and spend counters,
  one object per client (and per minted token with a budget), reserved
  from `src/worker/budget.ts` before a request is routed; and its gate
  (`src/budget/gate.ts`: suspension, tickets, activity log; passed on the
  request path in `src/worker/gate.ts`), whose
  suspensions every shard also checks on each write
  (`src/shard/suspensions.ts`, `writeAs` in `src/shard/base.ts`).
- Operator flows (`src/operator/`): `cluster-restore.ts`,
  `restore-keys.ts`, `audit.ts`.

Around the code:

- `operator-console/`: the operator console's page, style and browser
  script (`console.js`, plain JavaScript checked by `tsc -p
operator-console`), inlined by `scripts/build-console.mjs`;
  `test/browser/console.mjs` drives it in Chromium against a fake API.
- `client/`: the TypeScript client (`client/src/index.ts`, one file).
  `examples/queue-consumer/`: a consumer of the change push.
- `test/`: vitest inside workerd, one folder per `src/` folder (a
  component's tests in the folder of the same name), plus `test/e2e/`
  (the client and the chaos verification against the whole Worker),
  `test/repo/` (the repository's own configuration) and `test/support/`
  (shared helpers, fault injection, the linearizability checker; `clock.ts`
  the only clock and real waits, `fuzz.ts` seeded property inputs, `cost.ts`
  per-request cost counting, `agent-eval.ts` the agent evaluation's
  scripted agent and scorer), `test/compat/` (what the client must do
  against any supported server; `scripts/compat-check.mjs` runs it
  against the oldest), `test/rollback/` (the rollback check's
  workload, snapshot and phases; `rpc.ts` records and replays Durable
  Object RPCs, `cache.ts` carries Cache API entries, `mixed.phase.ts`
  runs this Worker before older objects; `contract.test.ts` runs in the
  suite and breaks each of the workload's checks once) and `test/sim/`
  (the seeded cluster simulation: `world.ts` the faults and the virtual
  clock, `order.ts` the order concurrent work takes effect in, `run.ts` the workload, `model.ts` the checkers; `scripts/sim.mjs`
  runs more seeds, `.github/workflows/sim.yml` nightly).
  `specs/`: spock models of the protocols; `specs/proofs/`: the
  proofs too slow for the check (`.github/workflows/proofs.yml` runs them
  when a spec changes); `specs/traces/`: runs of the
  real code a test records (`test/kv/*-trace.test.ts`: leases, queues,
  one idempotency key), which the check gives to `spock trace`.
- `.semguard/rules/*.dl`: one semguard rule per security invariant;
  `.semguard/fixture/`: a caught and an allowed example of each.
- `scripts/`: `tool.sh`, `semguard.sh`, `semguard-ratchet.mjs`, `semguard-fixture.mjs`,
  `spock.sh`, `build-docs.mjs` (used by the check); `rollback-check.mjs`
  and `compat-check.mjs` (another release beside this one, unpacked by
  `release-tree.mjs`); `agent-eval.mjs` (prints the agent evaluation's
  scorecard); `setup.mjs`
  (`npm run dev` creates `.dev.vars` with it; `npm run setup` prepares a
  first deploy, and deploys nothing); `smoke.mjs`,
  `load.mjs`, `readme-tour.mjs`, `restore-drill.mjs`, `latency-check.mjs`
  (operator tools that talk to a deployment); `rollback-check.mjs`
  (`npm run rollback`, local only: old and new code from git, in workerd). `load.mjs` and
  `readme-tour.mjs` refuse a non-local host unless `LOAD_CONFIRM` /
  `TOUR_CONFIRM` repeats its name; `smoke.mjs` and `restore-drill.mjs`
  have no such guard. `agent-conformance.mjs` and `playground.mjs`
  (the agent contract's checks and a narrated multi-agent demo; their
  steps in `agents-local.mjs`, which `test/e2e/agents-local.test.ts`
  runs) refuse any host but `localhost` and `127.0.0.1`.
- `docs/`: API reference (`api.md`), the agent guide (`agents.md`),
  architecture, deploying, runbook, and `openapi.json` (the data routes
  as OpenAPI 3.1, by hand; `test/repo/openapi.test.ts` checks it against
  `api.md` and the code: a new data route goes in both). The site build
  also publishes each page's Markdown, `openapi.json`, `llms.txt` and
  `llms-full.txt`.

## Invariants not to break

From [THREAT-MODEL.md](THREAT-MODEL.md) (ids in brackets):

- Every route but `/health` is rate limited and authenticated before it
  is routed [I1]; the one exception is the seven OAuth endpoints, rate
  limited first, served only while `oauthEnabled` is on [I40]; and the
  operator console's static page, rate limited first, served only while
  `ADMIN_CONSOLE` is "on" [I80]. The console keeps the admin token in
  memory and writes text, never HTML (semguard `console-token-in-memory`)
  [I81]; it calls only existing `/admin` routes [I83].
- `/admin` takes only the admin token; data tokens never reach it, and no
  data route reaches an operator action [I2, I11].
- Tokens are compared in constant time over SHA-256; client tokens are
  stored only as hashes [I3, I4].
- A data route checks the token's scope before any shard, coordinator,
  cache or R2 call [I5, I7, I9].
- A commit applies all its writes or none; a transfer id moves money at
  most once; a user balance never goes negative [I8, I10].
- Slot moves are fenced: one writer per slot, no lost acknowledged write
  [I17]. Restores are exact; promotions never reuse a version [I18-I20].
- The orphan sweep deletes nothing itself [I16].
- The client percent-encodes keys and ids into paths, and retries a write
  only with the same idempotency key [I12, I13]. It reads an answer's body
  only in `readBody`, under the attempt's time limit, so a body that breaks
  off or stalls is a `StrataError` (`network`/`timeout`, outcome unknown),
  never a raw `TypeError` (semguard `client-bodies-typed`). It follows no
  redirect (`client-requests-no-redirect`), and its errors name a bad
  input without quoting a caught error's message, which can hold the
  token (`client-errors-quote-no-input`).
- No path, key, prefix, cursor, token or client address is logged, and
  account and transfer ids only as `logRef(id)` (`src/core/log.ts`) [G1];
  `env`, a request and its context are never logged, serialized or spread
  whole; no CORS headers [G2]; no outbound network requests from `src/`
  [G3].
- Headers are read by a literal or a constant name, never one built at run
  time (semguard `header-reads-by-constant`). The data routes reach the
  Durable Objects only through `callOwner` / `callSharedOwner` and
  `coordinatorFor`, never a namespace of their own
  (`data-routes-reach-objects-via-router`), and call only the data RPCs
  (`data-routes-call-allowed-rpcs`, which lists them).
- Keys are well-formed Unicode: `validateKey` refuses a lone surrogate.

And in the code:

- Domain failures cross Durable Object RPC as a `Result`, never thrown
  (`src/core/errors.ts`): anything thrown out of a stub is infrastructure
  (semguard `domain-errors-not-thrown-over-rpc`).
- Only idempotent RPCs are retried (`withRetry`, `callOwner`,
  `callSharedOwner`, `callShard`); the list is in
  `.semguard/rules/idempotent-retries.dl`.
- A new error code goes in `ERROR_CODES` (`src/core/errors.ts`), gets a
  `STATUS_BY_CODE` and an `ERROR_GUIDANCE` entry (`retryable`, `hint`;
  `src/worker/http.ts`), a row in the docs/api.md
  "Errors" table, a place in the client's `StrataErrorCode`, a line
  in `.semguard/rules/error-codes-complete.dl`, an `EXPECTED_RECOVERY`
  entry (`test/support/agent-eval.ts`) its hint leads the scripted agent
  to, and a place in docs/agents.md, "Every error, and what to do".
- No `await` inside a `transactionSync` callback (ledger, key-value and
  slot changes): it must run to completion synchronously (semguard
  `no-await-in-transactionSync`).
- `Date.now()` never orders anything: versions and commits are ordered by
  sequence numbers; the clock is for expiry, throttling and durations.
  One named exception: a transfer attempt's number (`nextAttempt`,
  `src/coordinator/transfers.ts`) is `max(previous + 1, Date.now())`, so that it
  never repeats even after the coordinator purged the record and lost
  the counter; it only has to be new, and the `+ 1` keeps it increasing
  (semguard `clock-orders-nothing`, which marks it).
- Keys, prefixes and cursors are ordered with `compareKeys`
  (`src/kv/kv.ts`), as SQLite orders them, never with `<` on strings, which
  orders UTF-16 code units, nor `.sort()` without a comparator or
  `localeCompare`; a sort of ASCII names carries an exception (semguard
  `keys-compared-in-sqlite-order`).
- A key-value or transaction `Idempotency-Key` reaches a shard only
  through `storedIdempotencyKey` (`src/worker/scope.ts`), which gives key-scoped
  clients keys of their own; clients may not send keys starting with
  `auto:` or `@` (semguard `idempotency-keys-client-scoped`).
- Schema and RPC changes are expand-then-contract: a rollback runs the old
  code against the new data (`npm run rollback` checks it, a CI job).
- No runtime dependencies (`package.json` has only `devDependencies`).
- No dependency install scripts: `.npmrc` sets `ignore-scripts=true` (npm
  does not enforce `allowScripts`); one a dependency needs is run by name,
  `npm rebuild <package> --ignore-scripts=false`, after review.

## How to

**Add a route.** Write the handler in the right `src/routes/*.ts`
(`handle*` functions route; `dispatch(ctx, { GET, POST, ... })` picks the
method). Validate every path value with a `validate*` call before using
it, check the scope (`requireKeys`, `requirePrefix`, `requireLedger`,
`requireAccounts`) before any shard call, read bodies only with
`src/worker/http.ts` helpers. Wire it in `route` (`src/index.ts`) after the
guards; give it a fixed metrics name in `routeNameOf`
(`src/core/observability.ts`); if it is a `POST` that writes nothing, add it to
`READ_ONLY_POST_PATHS`. Document it in `docs/api.md` and `docs/openapi.json`, add tests, and a
line in `CHANGELOG.md` under "Unreleased". A new family of routes (or
of MCP tools) adds a name to `SERVER_FEATURES` (`src/core/version.ts`)
and to the client's `ServerFeature` and feature table.

**Add a semguard rule.** One invariant per file,
`.semguard/rules/<name>.dl`, starting with a `%` comment that says what
holds and why (with its THREAT-MODEL id) and ending with the
`found(File, Line, What)` query. Add a caught and an allowed example to
`.semguard/fixture/src/` (or `client/src/`), regenerate `expected.txt`
(command above), add a row to the CONTRIBUTING.md "Security rules" table
and a "checked by semguard `<name>`" to the invariant in THREAT-MODEL.md.
A justified exception is a comment on the line before:
`// semguard: -<rule> -- <reason>`.

**Add a spock model.** Models live in `specs/*.spock`; read
[The Little Checker](https://spock.leostera.dev) first. Copy the shape of
an existing spec: a header comment with what it covers, what must hold
and what it abstracts away; a `model fixed` of the code as it is,
expected to pass, and models of the bugs it rules out, each with its
`expect`. Format it with `scripts/spock.sh fmt specs` (the check fails on
an unformatted spec), check it with
`scripts/spock.sh check specs/<file>.spock`, then run
`scripts/spock.sh lint specs/<file>.spock` (not part of the check; a
large spec takes minutes, more with `--max-distinct`): an action or an
arm that no model takes is a gap to close with a model, or, if it can't
happen, a comment saying why. Give it a model `proved` too: leave
unbound what can be, set `deadlock = false`, state in `inductive` the
facts that carry the induction, and run `scripts/spock.sh prove
specs/<file>.spock --filter " proved" --workers 1` (the check can give a
model only one worker, and a step can pass with more and not with one).
The prover likes flat sets of tuples and one small action per kind of
message; it takes no recursion, no `choose` and no `len()` past 2. First search the bounded model with the
inductive facts as its `invariants`: a false one shows at once. A proof
over about 15 s goes in `specs/proofs/`, named in `proofs.yml`. List
it in docs/architecture.md "How it is verified", and name it in the
invariant it models in THREAT-MODEL.md.

## Testing conventions

- Tests run inside workerd with real Durable Objects, KV, R2 and the Cache
  API (`vitest.config.ts`); tokens are fixed there, no `.dev.vars` needed.
- Storage is shared by every test in a file: give each test its own key,
  account or shard name with `unique()` (`test/support/helpers.ts`).
- Inject time, randomness and sleeps (`RetryPolicy`, `ReadDeps`) instead
  of waiting; read the clock or wait only through `test/support/clock.ts`
  (semguard `tests-inject-time`), or with a
  `// semguard: -tests-inject-time -- <reason>` comment;
  `test/support/chaos.ts` injects faults, `test/support/linearizability.ts`
  checks histories, `forAll` (`test/support/fuzz.ts`) runs seeded
  property tests.
- A change that makes a request path cost more (an RPC, a SQL statement,
  a KV, R2 or Cache call) fails `test/routes/cost-budgets.test.ts`: raise
  the budget there and say why (CONTRIBUTING, "Cost budgets").
- A bug fix comes with a test that fails without it.

## Never

- Deploy, or run `cf deploy` (only `cf deploy --dry-run`, which uploads
  nothing), `cf workers delete`, `cf workers secrets ...`,
  `wrangler deploy`, `wrangler delete`, `wrangler rollback` or
  `wrangler secret ...`; touch secrets or tokens.
- Run the smoke test, the load test, the README tour or the restore drill
  against a real deployment. Only `scripts/smoke.mjs --read-only` may run
  against one, and only when the operator asks.
- Commit `.dev.vars` (git ignores it) or any credential.
- Turn dependency install scripts back on: no change to `.npmrc`'s
  `ignore-scripts=true` and no `--ignore-scripts=false` on an install
  (only the reviewed, by-name `npm rebuild <package>` above).
- Edit `.cloudflare/types/index.d.ts` by hand: run `npm run types`.
- Add CORS headers, an outbound `fetch`, or logging of paths, keys,
  prefixes, values or tokens.
- Silence a semguard rule without a `// semguard: -<rule> -- <reason>`
  comment that a reviewer can judge.
- Bump `client/package.json`'s version or `npm publish` by hand: merging
  a version bump to `main` publishes the client.
