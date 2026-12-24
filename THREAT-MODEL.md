# Threat model: stratadb

<!-- threat-model-format: 1 -->
<!-- Read by security reviews. Keep it current, and change it like code: a change that adds a surface,
a principal or an invariant updates this file in the same pull request. -->

## System

stratadb is a key-value store with multi-key transactions and a double-entry ledger, run as a Cloudflare
Worker (`src/index.ts`) over SQLite Durable Objects (shards), with KV (shard map, runtime config), R2
(backups, large values) and the Cache API (read cache). Each deployment is one Worker, deployed by hand
with Cloudflare's `cf` CLI from `cloudflare.config.ts`, with a single operator, used by server-side applications. A
deployment may restrict its Durable Objects to a jurisdiction (`JURISDICTION`: `eu`, `us`, `fedramp`; G10). The
TypeScript client (`client/`) is published on npm from GitHub Actions (`client.yml`). Tests (`test/`), `scripts/` (operator tools)
and the docs site do not ship in the Worker.

## Principals

- P1 Anonymous internet caller: anyone who can reach the Worker. Controls: method, path, headers, body of
  any request. Trusted for: `GET /health` only (and the operator console's static page, where a
  deployment serves it: S20).
- P2 Scoped client: an application holding a per-client token created with a `scope` (key prefixes, a
  ledger level none/read/write/system and ledger account prefixes). Controls: everything P1 controls, with
  that token. Trusted for: keys under its prefixes, and ledger actions up to its level on accounts under
  its account prefixes (crediting any account).
- P3 Full data client: holder of `API_TOKEN` (or a client token without a scope). Controls: as P2. Trusted
  for: every data route (`/kv`, `/batch`, `/transactions`, `/ledger`), not `/admin`.
- P4 End user of an application: supplies keys, account ids and values that an application passes to the
  client library or the API. Controls: those strings only. Trusted for: nothing.
- P5 Operator: holder of `ADMIN_TOKEN`; runs `/admin` routes and `scripts/`. Trusted for: everything in
  the deployment, including restore, rebalance, config and client management.
- P6 Repository contributor: opens pull requests, possibly from a fork. Controls: code and the pipeline
  file of the PR. Trusted for: nothing until merged.
- P7 Cloudflare account and the GitHub repository's admins: trusted (out of scope).
- P8 OAuth MCP client: an application (a hosted agent such as a claude.ai connector) holding an OAuth
  access token that a P2 or P3 delegated to it on the consent page (S12). Controls: `POST /mcp` requests
  with that token. Trusted for: what the delegating token may do, or less, through `/mcp` only.

## Assets

- A1 Stored values and keys of every application.
- A2 Ledger balances and entries: money must be neither created, lost nor moved twice.
- A3 Tokens: `API_TOKEN`, `ADMIN_TOKEN`, per-client tokens (stored as SHA-256 hashes in KV).
- A4 Backups and restored copies in R2 (30 to 37 days of history, including deleted values). The bucket
  is claimed by the first deployment that writes to it (`src/core/bucket-owner.ts`, an object naming its
  `DEPLOYMENT`): another deployment given the same bucket writes and deletes nothing in it, so it can
  neither overwrite this one's backups nor sweep its large values. The claim is a guard against operator
  error and goes by `DEPLOYMENT`, which the operator keeps equal to the Worker's name; a copy that keeps
  it unchanged is not told apart.
- A5 The right to publish the client on npm. CI holds no Cloudflare credentials and no npm token:
  `client.yml` publishes by npm's trusted publishing (OIDC), from `main` only.
- A6 Availability and integrity of the shard map during slot moves.
- A7 The optional export stream (`src/backup/export.ts`): when the operator adds a `pipelines` binding named
  `EXPORT`, every committed key-value version (keys and values, not large values' contents or object
  names) and every account balance and ledger entry leave the shards for the operator's own Basin
  Pipelines stream and the R2 bucket its sink writes to, and stay there for as long as the operator keeps
  them. Whoever can read that stream's tables reads A1 and A2. It is the operator's choice, made in
  `cloudflare.config.ts`, off by default; no request can turn it on or choose where records go. The log lines
  and metrics of the export carry LSNs and counts only (G1), and a failed send is logged by the error's
  name alone (its message could quote a record); checked by semguard `export-errors-logged-by-name`. The
  binding is read only in `Shard.exportBinding`, its `send` is called only in `exportBatch`, which only
  `Shard.exportChanges` calls, and no route or Worker file names `EXPORT` (checked by semguard
  `export-sink-confined`); only `src/backup/export.ts` writes the export's cursor, `export_state`, and the
  ranges of slot-move imports it passes over, `export_imports` (checked by semguard
  `export-cursor-writers`).
  What the stream gets is modelled in
  `specs/export-log.spock`: the log keeps every record R2 or, while the export is on, the stream lacks;
  the cursor advances only past records sent, logged as skipped or imported by a slot move (exported
  by the shard that committed them); the stream misses only a range logged as skipped, an import, or
  what R2 had before the export was turned on; imports never count towards the backlog that makes the
  export skip a range, and a range is skipped only while the stream's sends fail; what a cluster
  restore's settling changed on a copy is exported once it is promoted.

- A8 The optional feeds (`src/backup/feeds.ts`), each off until the operator turns it on for a prefix:
  search keeps, in each shard, a text index of the values under the prefixes indexed (FTS5 tables beside
  the data, gone with them) and, when the operator adds the `AI` and `SEARCH_VECTORS` bindings, sends those
  values to Workers AI to be embedded and keeps their vectors and keys in the operator's Vectorize index;
  the change push sends every committed change under the pushed prefixes (keys, versions and, up to 32 KiB,
  values) to the operator's queue (`CHANGES_QUEUE`) and whatever consumes it. Whoever can read that index or
  queue reads those parts of A1. Neither leaves the jurisdiction (`JURISDICTION`) unless the operator says
  so (`FEEDS_LEAVE_JURISDICTION`, as for A7). S15.

## Wanted

- W1 P1 reaches any route other than `/health`, or reads data or timing that reveals a token. Where: S1.
- W2 A P2 token reads, lists, writes or deletes a key outside its prefixes, exceeds its ledger level, or
  opens, reads or debits an account outside its account prefixes, by any route (kv, list, batch, transactions, large values, read cache, replays). Where: S2, S3, S4.
- W3 A data token (P2/P3) reaches an `/admin` operation, or an admin action can be triggered through a
  data route. Where: S1, S5.
- W4 Ledger integrity: a transfer applied twice, a user balance below zero, money created or lost across
  shards (2PC holds, retries, idempotency keys reused with another body, slot moves), or money created
  by a token below ledger level `system`. Where: S4. Source: README "Guarantees", docs/api.md "Ledger".
- W5 Data served from the wrong place: a read cache entry, snapshot, replayed idempotent result or
  restored copy that shows one application's or one version's data where another's is expected, or a
  read cache answer that is staler than docs/api.md allows, or a confirmed (default) read that serves
  a Cache API entry planted by another Worker on the same zone. Assumes stratadb has a zone of its own
  for `max-stale` reads (N6). Where: S2, S3, S5.
- W6 Client library: a P4 string (key, account id) changes the method, path or route of the request the
  client sends, or a client retry applies a write twice. Where: S6.
- W7 CI: a PR (P6) gets a secret, write access to the repository or a way to reach Cloudflare through
  a CI run, or input injection into a CI run. Where: S7.

## Not wanted

- N1 Denial of service by an authenticated client within its rate limit. Reason: accepted risk. Source:
  SECURITY.md.
- N2 Anything that needs the Cloudflare account itself. Reason: trusted principal. Source: SECURITY.md.
  That includes every Worker deployed on the same account: one can bind `SHARD`, `DIRECTORY` and
  `COORDINATOR` by `script_name` (and the KV namespaces and R2 bucket by id) and call the Durable Objects'
  RPC methods directly, operator actions included (restore, promotion, slot moves, purges), with no token
  at all. Tokens and scopes isolate callers of the Worker's HTTP routes and service binding, not code on
  the same account; deploy stratadb to an account whose every Worker is trusted as P5 is.
- N3 Deleted values staying in R2 backup history for 30 to 37 days (and the bytes of a large write that
  never committed, until the orphan sweep and the trash delete them, 33 to 34 days). Reason: documented
  behaviour with an erasure procedure. Source: SECURITY.md, docs/runbook.md "Erasing data".
- N4 A revoked or replaced client token working for up to about two minutes. Reason: per-isolate cache
  of client records over eventually consistent KV; rotate by creating the new client first. Source:
  `src/worker/clients.ts` header, docs/api.md, docs/runbook.md.
- N5 Keys shared between clients: two clients that use the same key see each other's writes, and clients
  without key prefixes (and `API_TOKEN`) share key-value idempotency keys, as clients without account
  prefixes share transfer ids. Reason: scopes limit what a token may touch; they are not namespaces, and
  such clients may touch every key or account anyway. A client with key prefixes has idempotency keys of
  its own (I6) and one with account prefixes its own transfer ids (I21); overlapping prefixes given to two
  clients overlap in both. Source: docs/api.md "Per-client tokens and scopes".

- N6 A `max-stale` read serving a value or pointer that another Worker on the same zone planted in the
  Cache API (`caches.default` is shared by every Worker on a zone, and a stale read trusts its entries
  without asking a shard). Reason: deployment assumption; a confirmed read checks every cached value
  against the shard's digest. Source: docs/deploying.md "give stratadb a zone of its own",
  `src/kv/read-cache.ts` header.
- N7 Data outside the jurisdiction of a deployment that sets `JURISDICTION` (G10), other than in its
  Durable Objects and its bucket: the Worker handles requests, values included, in whichever data centre
  receives them; Workers KV (client records, whose scopes name key and account prefixes; the shard map;
  the runtime configuration), Analytics Engine (route names, client and caller names, statuses) and
  Workers Logs are global. Reason: those products take no jurisdiction; no stored value or ledger entry is
  kept in them, and the read cache, which would keep values, is off. The bucket's jurisdiction is set in
  `cloudflare.config.ts`, which the Worker cannot check. The optional export stream (A7), which keeps values and
  ledger entries, makes no residency promise: with a jurisdiction set a shard refuses to export unless
  `EXPORT_LEAVES_JURISDICTION` repeats it (`src/backup/export.ts` `exportRefusal`, test/backup/export.test.ts), and
  with it the exported data may leave the jurisdiction. Source: docs/deploying.md "Data residency".

- N12 What remains of OAuth in Workers KV: a consent form submitted twice at once from two locations can
  yield two codes (each a grant of the same person's token, which they typed for that application), and
  the codes and tokens issued before the records moved into the clients' Budget objects (legacy:
  without a client name; access tokens for an hour, refresh tokens until their next use, which moves
  the grant) can be honoured twice under a race and take up to about two minutes to be seen revoked.
  Reason: the form is not tied to a client until the token is typed, and the legacy records expire or
  move by themselves; exact single use, and revocation within 10 seconds, hold for everything issued
  since (I47, I48). Source: `src/worker/oauth.ts` header, docs/api.md "OAuth for MCP".
- N13 What a suspension does not stop at once. A suspended client's reads are answered for up to 10
  seconds after the suspension in an isolate that checked the client shortly before (each isolate keeps
  a client's answer that long; the shards check writes only, I63). A write of a client on the cached
  path (no write budget and no `exactSuspension`) is stopped by its shard once the suspension reached
  it; on a shard it has not reached yet (unreachable, until the alarm's next hand-over), such a write is
  let through for up to those 10 seconds, and one let through just before may run for its own time limit
  (about 30 seconds; `suspend` answers `drained: false` and `effectiveBy`, the time by which both have
  passed). The commit of a two-phase write prepared before the suspension, whose coordinator decided
  it, still lands (`shards.inDoubt`, I63). After a resume, an isolate that kept the suspended answer goes
  on refusing for up to 10 seconds, and a shard the lifting has not reached refuses writes until it
  does. A suspension set before the shards' check was deployed reaches the shards only once a request of
  the client names it to its object (or the operator suspends it again). While that deploy rolls out, a
  write sent by a Worker of the release before carries no client (`by`), so no shard refuses it: only the
  gate does, as before, and `drained: true` holds for this release's Workers' writes. On the cached path,
  when the client's object cannot be reached and the isolate holds no answer, the request goes through
  (fail open, logged `client gate unavailable`) and its activity entry is dropped (counted, logged
  `activity entry not recorded`), so the log can miss a write. `API_TOKEN` cannot be suspended (rotate
  it), and its requests are not in any activity log; a client's activity log outlives the client, so a
  client created again under the name reads the earlier one's entries (route names, statuses and ids
  only, I46), though not its suspension, which deleting the client ends. Repeated requests without an
  `Idempotency-Key` fold into one entry with a count, keeping the first one's request ids. Reason: an
  exact check on every request would put a Durable Object call before every write of every client (the
  shards' check costs none, but sees only writes, and only once handed the suspension), and
  make that object a single point that refuses the client's writes when it is unreachable; a client
  that needs an instant, fail-closed stop opts in with `exactSuspension` (or has it with a write
  budget, which pays that call already). The shared token is the operator's own, and its writes are
  not ordered through one object; the log is the operator's audit trail. Source: `src/worker/gate.ts`
  header, docs/api.md "Suspending a client", "Activity log".
- N14 The time a text search takes. FTS5 runs a query's `MATCH` over the shard's whole index before the
  key ranges of the caller's scope narrow it, so its time grows with the matches outside the scope too:
  a caller who times many searches could estimate how common a word is among indexed keys it may not
  read. Reason: accepted risk, bounded by a query's 16 words and the per-request rate limit; capping the
  rows `MATCH` visits would make which in-scope keys are found depend on keys outside the scope, which
  I55 rules out. The index of a shard holds every indexed prefix, so an operator for whom this matters
  places each such client's prefix on shards of its own ([tenant placement](docs/api.md#tenant-placement)):
  a text search whose prefix is under a placement asks only that placement's shards, and their index
  holds no key outside it, so its time depends on that placement's keys alone (I61). Without placements,
  for a search whose prefix is not under one, and for semantic and hybrid search (one Vectorize index
  per deployment, whose query time placements do not change), the risk stands: an operator indexes only
  one client's data per deployment, or does not give search to clients that must not learn about each
  other.

## Validation

- V1 A finding names the request (method, path, headers that matter), the token class that sends it
  (P1 to P5), and the handler path from `src/index.ts` `route` to the operation.
- V2 Behaviour can be checked with the workerd test suite: `npm run check` (vitest in workerd with the real
  Durable Objects, KV and R2 simulators). Write-heavy checks never run against a deployment that holds real data.
- V3 The "checked by semguard" claims below hold only for files semguard can parse: it reads a file it
  cannot parse as one with no syntax, where no rule finds anything. A parse error is a violation of its
  own, checked by semguard `files-parse`, so `scripts/semguard.sh check` fails on one.
- V4 Schema and RPC changes are expand-then-contract, so that a rollback runs the old code against the new
  data: `npm run rollback` (`scripts/rollback-check.mjs`, a CI job on every pull request and on `main`
  against the merge base, and nightly against each of the last five merges, `.github/workflows/rollback.yml`)
  runs the previous release on storage the new code wrote (every Durable Object class, KV, R2 and the
  Cache API entries), reads it back, runs its alarms and writes and a slice of its own tests, and the other
  way round; a contract step taken too early fails it (`test/rollback/contract.test.ts`, `npm run rollback
-- --self-test`). Every check of the workload can fail (each is broken once in the contract test), and a
  step is skipped only where the release running it lacks the route (by the markers in
  `scripts/rollback-check.mjs`): a skip in this release fails the check.
  What it proves, beyond the workload's reads:
  - Each Durable Object RPC the workload made (class, method, arguments) is replayed against the other
    release's objects on the same storage, and its answer compared with the writer's own replay there: a
    method that release lacks, a call that throws, or an answer missing a field the writer's had is
    reported, and throwing fails the check (a deploy also fails on the other two).
  - A Worker of this release before the other release's objects (`mixed`): the methods those objects lack
    are made to throw as an old object's would, and the workload's steps that then fail are reported: the
    callers that do not tolerate the older objects. A deploy that needs them must wait for the objects.
  - Cache API entries one release wrote are read by the other (`rb/cached` must be a hit both ways).
    What it does not prove:
  - The other release's Worker with this release's objects, or objects of two releases calling each
    other, run only as the replay above (calls the new code made, against old objects), not as the old
    code running; the mixed phase emulates only missing methods, not old code's other behaviour.
  - Answers are compared by shape (fields present), not value; state that only a long-running deployment
    reaches (a slot mid-move, a promotion, a transfer awaiting approval at the cutover) is only as covered
    as the workload and the test slice reach it.
  - The full-text index as each release builds it: a shard derives it again (`rebuildSearchIndex`,
    `search-index.ts`) only after a gap in its log, a promotion or vectors turned on, so entries one
    release tokenized are searched by the other as they are. A tokenizer or FTS table change is not
    checked here (the workload's search would pass on either index); such a change must rebuild the index
    in a migration of its own, and be reviewed as a contract step.
  - Workers KV is read across releases (the shard map, the configuration, the search prefixes), but its
    eventual consistency is not modelled: each phase reads what the other wrote, at once.
- V5 What a request costs (Durable Object RPCs, SQL statements, KV, R2 and Cache API calls) is budgeted
  per main request path, features off and on, in `test/routes/cost-budgets.test.ts`: a change that makes
  a path cost more, which is also more work a caller can make the service do per request, fails it until
  the budget is raised in review.
- V6 A test's outcome does not depend on when it runs (the hour, a rate limit or budget window, the
  machine's speed), so a failure of a test that checks an invariant is a finding, not a flake. Tests hand
  the code under test its time where it takes one, and otherwise read the clock and wait only through
  `test/support/clock.ts`; a real wait it does not cover carries a reviewed exception. Checked by semguard
  `tests-inject-time`. What the tests prove holds of the code that ships only if nothing that ships
  imports a test helper (fixed tokens, fault switches, patched prototypes): checked by semguard
  `code-imports-no-tests`.

## Surfaces

### S1 Edge: routing, rate limit, authentication

- paths: `src/index.ts`, `src/routes/data.ts`, `src/worker/auth.ts`, `src/worker/clients.ts`, `src/worker/rate-limit.ts`, `src/worker/http.ts`, `src/core/config.ts`
- reached by: P1, P2, P3, P5
- input: the whole request
- invariants:
  - I1 Every path except `/health` passes `requireBearerToken` and `enforceRateLimit` before any routing: a failed
    authentication counts against its address, an IPv6 one by its /48 (so guessing tokens is throttled), an authenticated request against
    its client, and a service-binding call against its caller name. From an address over its limit, a client
    token that would need a KV lookup is counted first, and unknown client names are cached apart from real
    ones, so guesses can neither cost lookups nor evict real clients' records. Accepted: an address over its
    limit is still let in with a correct token, since refusing it would lock out every client behind a shared
    address while one caller keeps guessing; a 256-bit token is not guessable within any budget.
    The one other exception is the OAuth endpoints of the MCP server, while the operator has turned them
    on (S12, I40); and the operator console's static page, while the deployment serves it (S20, I80).
    Enforced: `src/index.ts` `route`; checked by semguard `authenticated-routes` (which also holds that
    `refuseWritesWhenReadOnly` runs before any routing).
  - I2 `/admin` paths require `ADMIN_TOKEN`(`_NEXT`); other paths require `API_TOKEN`(`_NEXT`) or a client
    token; neither opens the other, and a data token equal to an admin token refuses every request (503), and so does a token left at a public example value from `.dev.vars.example`, except on a loopback address (`npm run dev`).
    Enforced: `src/worker/auth.ts` `secretFor`, `requireBearerToken`, `src/index.ts`
    `route`; checked by semguard `admin-token-routes` (the token is chosen by `ADMIN_PREFIX`, only that branch
    reaches the admin routes, each secret and the client-token lookup sit in their own scope's branch) and
    `secrets-only-in-secretFor` (the secrets are read nowhere but `secretFor`).
  - I3 Token comparison is constant time over SHA-256 digests. Enforced: `src/worker/auth.ts`; checked by semguard
    `constant-time-secret-compare`.
  - I4 Client tokens are stored only as hashes; a revoked client is refused once cached records expire
    (N4). A creation that loses a race for its name usually answers `client_exists` rather than a token
    that no longer works (the record is read back after it is written), but not always: the read-back
    catches only a write landing between this one's write and its read, so two creations of one name,
    even from one location (more often from two, within KV's propagation delay), can both succeed, the
    later replacing the earlier token; operators list the clients after creating one (docs/api.md). KV
    has no conditional write; an exact answer would need client records kept in a Durable Object's
    storage rather than KV. Enforced:
    `src/worker/clients.ts` `clientOfToken`, `createClient`, `deleteClient`; that only `src/worker/clients.ts`,
    `src/core/config.ts`, `src/worker/oidc.ts` (I24) and `src/cluster/residency.ts` (G10) write the CONFIG namespace (token
    hashes, runtime config, OIDC settings, the recorded jurisdiction), and only the Directory the SHARD_MAP
    hint, is checked by semguard `kv-writers` and, by type, `kv-writers-typed`.
  - I24 A Workers OIDC token (prototype) opens only the data routes, as the client an operator bound its
    exact subject to: ES256 under a pinned key (stratadb fetches no keys, G3), the pinned issuer (never the
    `/federated` one) and audience, `iat` and `exp` present, at most an hour of lifetime and 60 seconds of
    skew; a Preview's or local development's subject never matches, and a deleted client revokes it for
    good (a binding names the client's id and `createdAt`, so a client created again under the name is
    not bound, I87; a binding to a client that does not exist is refused).
    Enforced: `src/worker/oidc.ts` `clientOfOidcToken`, called from `requireBearerToken` for `scope === "api"`
    only, and only `src/worker/oidc.ts` writes its settings (CONFIG `oidc`, `PUT /admin/oidc`); checked by
    semguard `admin-token-routes` (looked up only for the data scope; the settings writes are operator
    actions) and `kv-writers`, and by test/worker/oidc.test.ts.
  - I25 A read-only client (its scope's `readOnly`, set when an operator creates it) changes nothing: every
    request it sends but `GET`/`HEAD`/`OPTIONS` and the POST routes that only read (`READ_ONLY_POST_PATHS`) is
    refused 403 `forbidden` before it is routed, whatever its path, so no data route has to check it (an MCP
    tool call's request is checked the same way before `handleData`, I26); a
    Workers OIDC token carries its bound client's flag (I24). A record without the flag is read-write
    (expand-then-contract); a rollback to code from before the flag makes read-only clients read-write, so
    they are deleted first. `GET /whoami` answers a data token its own client name, credential kind, scope
    and the request limits, never a token or hash, and is a data route (I1, I2).
    Enforced: `src/index.ts` `refuseWritesWhenReadOnly`, `src/worker/clients.ts` `storedScope`,
    `validateScope`, `src/routes/whoami.ts`; checked by semguard `authenticated-routes` (the function runs
    before any routing), and by test/worker/auth.test.ts ("read-only clients") and
    test/routes/whoami.test.ts.
  - I86 A caller's correlation headers reach the logs only in a form that cannot carry its data: a W3C
    `traceparent` by its trace id alone (`traceId`: the header matched whole as version `00`, 32 and 16
    lower-case hex, neither all zeros, 2 hex of flags; anything else is ignored and the request goes on
    under a trace id of its own), never the header, its parent id or `tracestate`; an `x-request-id` only
    when 1 to 64 of `A-Z a-z 0-9 _ -` (`clientRequestId`). The response's `traceparent` is built from the
    trace id and a new span id, never from the caller's text, and carries no CORS header (G2). An MCP tool
    call's request is given the outer request's trace id on its context, not the header (no header of the
    caller's but its token reaches a tool's route, I26), and its log line carries it. Nothing else is
    recorded: no span, no telemetry sent (G3), Workers traces off (G1). Accepted: the trace id is the
    caller's choice, so a caller can make its lines share another's trace id; it orders nothing and
    opens nothing, and `requestId`, always new, still tells requests apart.
    Enforced: `src/core/observability.ts` `traceOf`, `traceparentOf`, `src/worker/http.ts`
    `clientRequestIdOf`, `src/index.ts`, `src/routes/mcp.ts` `callData`; checked by semguard
    `header-reads-by-constant` and `log-fields-flat` (a flat `traceId` of a `Trace` or `RequestContext`),
    and by test/core/observability.test.ts ("trace id in the logs") and test/routes/mcp.test.ts ("MCP
    trace correlation").
  - I87 A client deleted and created again under the same name is another client, even when both were
    created in the same millisecond: nothing bound to the first (a minted token, a Workers OIDC binding,
    an OAuth grant, a saga's or a change set's recorded credential, a branch and its `Idempotency-Key`
    records) stands for the second. Each client record has a random id (`createClient`: "c" and 128
    bits from `crypto.getRandomValues`; a record made before ids reads as `t<createdAt>`), and every
    binding records the id and the creation time of the record its request authenticated with. A
    binding is compared with the client by its id when it recorded one, and else by its creation time,
    as before ids: a binding made before this release, or by the release before during a rollback,
    stands for its client as it did (whether or not that client's record has an id), and stops once the
    client is created again at another time. A shard asked by a Worker of the release before, which
    sends no id, compares by creation time too. This is never weaker than comparing creation times, and
    every binding this release makes is checked by id. The first one's change sets and sagas are not found,
    listed, cancelled or replayed by the second (`startedBy` in `src/core/credentials.ts`; an
    `Idempotency-Key` of theirs is refused `idempotency_conflict`); the operator sees them all. A key-value
    `Idempotency-Key` stays the name's. The id is internal: no answer shows it.
    Enforced: `src/core/client-id.ts` (`clientIdOf`, `bindingOf`, `sameClient`, and `rowStandsFor` with
    `SAME_CLIENT_SQL` for a branch's rows), `src/worker/clients.ts`, `src/worker/delegation.ts`,
    `src/worker/oidc.ts`, `src/worker/oauth.ts`, `src/core/credentials.ts` `credentialLapse`,
    `src/kv/branches.ts` (shard migration 43); checked by semguard `client-identity-by-id` (a client's
    creation time is never compared outside `src/core/client-id.ts`), and by
    test/worker/client-identity.test.ts and the "same millisecond", "before ids" and "release before"
    tests of test/routes/branches.test.ts, test/routes/oauth.test.ts, test/routes/changesets.test.ts,
    test/worker/oidc.test.ts and test/coordinator/sagas.test.ts, and by
    test/worker/client-created-again.test.ts.
- sinks: every handler.

### S2 Key-value and batch routes

- paths: `src/routes/kv.ts`, `src/routes/batch.ts`, `src/kv/kv.ts`, `src/coordinator/kv-commits.ts`, `src/kv/read-cache.ts`,
  `src/kv/large-values.ts`, `src/cluster/router.ts`, `src/cluster/shard-map.ts`, `src/core/validation.ts`, `src/worker/scope.ts`
- reached by: P2, P3 (with P4 strings inside)
- input: key (path), prefix and paging parameters, `If-Match`/`If-None-Match`, TTL, idempotency key, body
- invariants:
  - I5 Every key named by a request, and every listing and change-feed prefix, is checked against the
    token's prefixes before any shard is called (`GET /kv-changes` like `GET /kv`; a feed's cursor names
    only a slot and a sequence, and is refused for another slot than its prefix's, so it reaches no other
    prefix's changes). Enforced: `src/worker/scope.ts` `requireKeys`, `requirePrefix`; checked by semguard
    `scoped-data-routes` (a check runs before any shard, coordinator, read cache or R2 call on every path from
    a data route handler; which keys it names is left to review and tests), and `data-routes-reach-objects-via-router`
    (the data routes name no Durable Object namespace, take no stub and read no `env` binding by a computed
    name, so the router's and `coordinatorFor`'s calls are the only ways in that rule has to know). A key,
    prefix or cursor reaches SQLite only as a bound parameter, never as SQL text: checked by semguard
    `sql-text-from-constants`. A token's own key prefixes are checked as a request's prefix is
    (`validatePrefix`: well-formed Unicode, no longer than a key) when its client is created: `src/worker/clients.ts`
    `validateScope`; checked by semguard `scope-prefixes-validated` (any scope literal, one with a spread,
    one declared or returned as a `ClientScope`, `Object.assign` and `.keys =`: its keys come from names that
    went through `validatePrefix`). Keys, prefixes and cursors are
    ordered as the shard's SQLite orders them (UTF-8 bytes), never with JavaScript's `<`, which orders
    UTF-16 code units: `src/kv/kv.ts` `compareKeys`; checked by semguard `keys-compared-in-sqlite-order` (also
    no comparator-less `.sort()` and no `localeCompare` in `src/`; sorts of ASCII shard names and account ids
    carry exceptions).
  - I6 Reads at a snapshot, conditional writes and idempotent replays answer only for the same key and
    request. A token with key prefixes has idempotency keys of its own (stored as `@<client>:<key>`, or
    `@<client>.<digest>` when longer than an id may be), so another client cannot take one it will use or
    learn that it used one: other scoped clients' keys carry their own names, and a client-sent
    `Idempotency-Key` starting with `@` is refused, so a token whose keys are stored as sent cannot name
    one. Enforced: `src/kv/kv.ts` `validateClientIdempotencyKey`, `src/worker/scope.ts` `storedIdempotencyKey`;
    checked by semguard `idempotency-keys-client-scoped` (in the key-value and transaction routes the
    header's value goes to `storedIdempotencyKey` and to nothing else but a validator or a comparison; the
    header's name is followed through aliases, and every header there is read by a literal or a constant).
    An idempotency key shared by a single-slot write and a multi-slot transaction answers each for its own
    commit: a slot's record under the key is the record of the commit that wrote there, and a key is never
    taken from a prepared part, by a write or by a lease or queue call (`src/kv/kv.ts` `commitKeys`,
    `src/kv/keyed.ts` `findKeyed`, `src/kv/txn.ts`); modelled in
    `specs/kv-idempotency.spock` (`keyed_takes_key`), proved for any number of slots (`proved`) and
    checked against recorded runs of the real rules (test/kv/idempotency-trace.test.ts). Collecting expired and superseded versions never changes what a reader
    sees, so an overwritten value never comes back (`src/kv/kv.ts` `writeVersion`, `collectGarbage`);
    modelled in `specs/ttl-gc.spock`, and the order a batch takes rows in, in `specs/gc-batch.spock`.
  - The change feed (`GET /kv-changes`) shows only committed versions, each once, in commit order, and
    never skips one silently: its cursor moves only past versions it returned (or commits with nothing
    under the prefix), and a cursor whose history is gone (below the slot's snapshot floor, which
    collection raises to at least every version it deletes) or ahead of the slot answers
    `cursor_expired`. The cursor means the same on a slot's new owner: the target serves only once the move
    is activated. Enforced: `src/kv/kv.ts` `readChanges`, `collectGarbage`, `src/shard/data-rpcs.ts` `kvChanges`;
    modelled in `specs/change-feed.spock`; `kvChanges` is listed in semguard `idempotent-retries` (a read)
    and `data-routes-call-allowed-rpcs`.
  - A confirmed read serves a cached value only when its SHA-256 matches the digest the shard sends with
    "unchanged"; a mismatch is a miss. Enforced: `src/kv/read-cache.ts` `readThroughCache`, `src/shard/data-rpcs.ts`
    `readLatest`; modelled, with the `max-stale` bound and `minSnapshot` read-your-writes, in
    `specs/read-cache.spock`. That only `src/kv/read-cache.ts` uses the Cache API, keyed under the deployment's origin from
    `cacheOrigin` and never the request's URL or Host, is checked by semguard `cache-namespace` and, by type, `cache-namespace-typed`.
  - I23 Every value a request names is validated before it is used: path values, query parameters
    (`prefix` and `after` no longer than a key, numbers as numbers) and the `Idempotency-Key` (an id's length
    and alphabet). Enforced: `src/core/validation.ts`, the route modules; checked by semguard
    `validated-path-params`, `validated-query-params` and `idempotency-header-validated`, and that every
    header is read by a name fixed in the code (a literal or a constant, never one built at run time, which
    could read the `Idempotency-Key` past those rules) by `header-reads-by-constant`.
- sinks: shard SQL, R2 large-value objects, Cache API entries.

### S3 Transactions

- paths: `src/routes/transactions.ts`, `src/kv/txn.ts`, `src/coordinator/coordinator.ts`, `src/ledger/holds.ts`
- reached by: P2, P3
- input: read set with versions, write set, snapshot, idempotency key
- invariants:
  - I7 Every key in `reads` and `writes` is checked against the token's prefixes. Enforced:
    `src/routes/transactions.ts`, `src/worker/scope.ts`; checked by semguard `scoped-data-routes`.
  - I8 A commit applies all writes or none, only if every read is still at its version; a part's commit
    or abort that reaches a shard not owning its slot is refused with `stale_map` and routed again, never
    taken as done; a promoted copy's part of an earlier attempt of the transaction, or of a committed one
    whose record was purged (remembered in `kv_committed`), commits with the rest, and a newer attempt
    adopts it and gives it back if it aborts; a prepare of an attempt that began more than a day ago (a
    commit record's life) is refused, so a stale one never applies a committed attempt again; a very late
    abort never drops a part whose writes a later attempt committed elsewhere: a coordinator run that lost
    the race to decide aborts its parts only while the record says its own attempt is aborting or aborted,
    and an abort message leaves a part a promotion restored, or an abort gave back, to the in-doubt check
    (`adopted_from` equal to its attempt; `markRestoredKvParts`); a prepare of another transaction under
    a reused idempotency key never drops such a part (it is refused with `transaction_conflict` until the
    in-doubt check settles the part). Enforced: `src/kv/txn.ts` (`abortKvPart`, `prepareKvPart`),
    `src/coordinator/coordinator.ts`, `src/coordinator/kv-commits.ts` (`prepare`), `Shard.promoteCopy`; modelled in
    `specs/kv-commit-expiry.spock` (late aborts, `late_abort`; a reused key, `reused_key`); that a `transactionSync` callback never waits (no `await`, no
    call of a promise-returning function of its file or a promise-returning `this` method inherited from
    another file of the chain; a callback passed to `transactionSync`, to `write`, or to the restore's and
    the export's transaction parameters) is checked by semguard `no-await-in-transactionSync`, its list of
    inherited methods kept complete by `inherited-async-listed-typed`; `write` refuses a promise-returning
    callback in its type (`Sync`, `src/shard/base.ts`).
- sinks: shard SQL across slots.

### S4 Ledger

- paths: `src/routes/ledger.ts`, `src/ledger/ledger.ts`, `src/coordinator/transfers.ts`, `src/ledger/holds.ts`, `src/operator/audit.ts`
- reached by: P2 (by ledger level), P3
- input: account id, kind, transfer from/to/amount/id
- invariants:
  - I9 Opening a `system` account, or transferring out of one, needs ledger level `system` (both create
    money); other transfers need `write`; reads need `read`. Enforced: `src/worker/scope.ts` `requireLedger`,
    `src/routes/ledger.ts` `putAccount`, `requireSystemToDebitSystem`; checked by semguard `scoped-data-routes`
    (that a check runs first, not which level it asks for).
  - I21 Opening or reading an account, its entries, and the debited account of a transfer must be under
    the token's account prefixes (when it has any); the credited account need not be. Accepted: a
    transfer tells such a token whether the credited account exists (`account_not_found`, whichever leg
    fails first), as paying it would; reordering the checks so an unfunded debit answers first would
    only make the probe cost one unit of a funded account, and would not hold on the coordinator path,
    where the two legs are refused on different shards. Accepted too: a credit that would take the credited
    account past the balance cap is refused (`balance_limit_exceeded`), so a token that can pay it could
    learn that its balance is near the cap. Only a system-level token can pay amounts that large (it mints
    them), the answer changes only within 1e12 of the 4e15 cap, and reaching it means paying thousands of
    accepted transfers into the account, which is visible in its entries. Account ids are not secret (see G1). Such a token's
    transfer ids are under its account prefixes too, so tenants cannot take each other's transfer ids or
    learn which were used. Account prefixes end in a separator (`:` `.` `@` `_` `-`), so `shop:` never covers
    `shopify:`; key prefixes are matched as given (`shop` covers `shopify`), so operators end them in a
    separator. Enforced: `src/worker/scope.ts` `requireAccounts`, `requireTransferId`, `src/worker/clients.ts`
    `validateScope`, `src/routes/ledger.ts`; checked by semguard `ledger-account-scope` (`requireAccounts`
    runs before any shard or coordinator on every path from the ledger handler) and `transfer-id-scoped`
    (`requireTransferId` runs before the one-shard transfer, the coordinator and any stub's `transfer` or
    `run`; by line, so a check made only in one branch is for review). Only `API_TOKEN` gets a
    transfer's `Server-Timing` header, which says whether two accounts share a shard: checked by semguard
    `server-timing-api-token-only` (the branch's test is the `DEFAULT_CLIENT` comparison or a `&&` of it; the
    header named as a string, a constant or an object literal's key).
  - I10 A user account never goes below zero; a transfer id moves money at most once; after a promotion
    rewinds one leg's shard, its restored holds are settled so the transfer ends on both legs or neither
    (unless that shard was restored to before it held the leg), also when the transfer is sent again after
    its record's purge and that attempt is given up (an adopted hold goes back to the attempt it was made
    for); a leg the coordinator recorded as lost is never applied later by that attempt (its commit leaves a
    tombstone that refuses a late prepare, `lost_legs`, which moves with its slot), only by the transfer
    sent again: through the coordinator once it has forgotten the transfer (a new attempt), or, once a
    rebalance put both accounts on one shard, through the one-shard path, which applies the missing leg
    alone (one matching entry, no hold left on either account; funds checked as for any debit), so the
    transfer ends whole and its id still moves money once; a very late abort never drops money a later attempt moved: a coordinator run that lost the
    race to decide aborts its legs only while the record says its own attempt is aborting or aborted, and
    an abort message leaves a hold a promotion restored, or an abort gave back, to the in-doubt check
    (`adopted_from` equal to its attempt; `markRestoredHolds`). Enforced: `src/ledger/ledger.ts`,
    `src/ledger/holds.ts` (`abortLeg`, `prepareLeg`), `src/coordinator/transfers.ts` (`resolve`, `prepare`),
    `Shard.decideForgotten`, `Shard.promoteCopy`; modelled in `specs/transfer.spock` (proved for any
    number of attempts and messages with no shard rewound, `specs/proofs/transfer.spock`; a rewound shard
    with three messages in flight and two attempts, `rewound_wide`; and with the id reused for other
    accounts, `rewound_other_accounts`) and `specs/transfer-paths.spock` (both
    paths for one transfer id across a rebalance: at most once, and a lost leg put right, `heals`); that
    the Worker and the Durable Objects retry only methods on an
    idempotent list (`withRetry`, `callOwner`, `callSharedOwner`, `callShard`; a stub from `getByName`,
    `src/cluster/residency.ts`'s `shardStub`, `directoryStub` or `coordinatorStub`, or the helpers over them)
    is checked by semguard `idempotent-retries`, and that a ledger transaction runs to completion by `no-await-in-transactionSync`.
- sinks: balances and entries in shard SQL.

### S5 Operator routes, backup and restore, slot moves

- paths: `src/routes/admin.ts`, `src/routes/backup.ts`, `src/backup/backup.ts`, `src/operator/restore-keys.ts`,
  `src/operator/cluster-restore.ts`, `src/shard/promotion.ts`, `src/shard/slot-moves.ts`, `src/slots/ownership.ts`, `src/shard/slot-data.ts`,
  `src/slots/partition.ts`, `src/directory/*.ts`, `src/shard/*.ts`, `src/backup/changelog.ts`, `src/core/digest.ts`,
  `src/core/migrations.ts`, `src/directory/orphan-sweep.ts`, `src/backup/export.ts`
- reached by: P5 (and internally by alarms and the hourly Cron Trigger)
- input: shard names and suffixes, times, shard counts, config JSON, client names and scopes
- invariants:
  - I11 Only `ADMIN_TOKEN` reaches these routes (I2), and no data route reaches an operator action (the
    admin route modules, restore, audit, client and config functions, the Directory's and shards' operator
    methods). Live shards refuse restore-delete. Enforced: `src/routes/backup.ts`, `Shard.discardCopy`; checked
    by semguard `admin-token-routes`, that `discardCopy` is the one caller of `storage.deleteAll` by
    `storage-deleteAll-sanctioned`, and that the data routes call only the Shard's data RPCs and only
    `run`/`runKv` on a coordinator by `data-routes-call-allowed-rpcs`.
  - I16 The orphan sweep never trashes an object that a version in a shard of the map refers to, that is
    in a shard's trash, or that is under a day old, and deletes nothing itself: what it trashes waits out
    the 32-day grace period like a collected value. POST /admin/orphan-sweep only runs it sooner; it takes
    no input. Enforced: `src/directory/orphan-sweep.ts`, `src/kv/kv.ts` `blobIdInUse`, `trashOrphans`; modelled in
    `specs/large-values.spock` and `specs/orphan-sweep.spock`; that the sweep deletes nothing itself, and
    that only `src/backup/backup.ts` and `src/kv/large-values.ts` put R2 objects, and only `pruneBackups`,
    `discardBlob` and `Shard.sweepExpired` (the trash) delete them, is checked by semguard `r2-writers` and, by type, `r2-writers-typed`.
  - I17 During and after a slot move, at most one shard accepts writes for the slot, only the shard the
    Directory's map names does, and no acknowledged write is lost, whatever order the Directory's calls
    arrive in: every slot call carries the move's id and a fence, and a shard refuses one older than the
    newest it accepted for the slot, so a call a crashed Directory step left in flight cannot freeze,
    reopen, overwrite or activate anything once a later step or the abort reached the shard. An aborted
    move's source serves again even when its target is gone for good. A placement's carve of a slot is
    such a move narrowed to a prefix (I60). Enforced: `src/slots/ownership.ts`
    `requireOwned`, `src/shard/slot-moves.ts` `requireFresh`, `requireNewerMove`, `src/shard/slot-rpcs.ts` (the slot
    calls), `src/directory/moves.ts` (`moveOn`, `abortMove`); modelled in `specs/slot-moves.spock` (proved
    for any number of moves, writes and faults between two shards in `specs/proofs/slot-moves.spock`), the copy of
    holds across a rollback in `specs/holds-paging.spock`, and the alarm working through moves while one
    fails for good in `specs/move-alarm.spock`; that no
    fence, version or sequence number is taken from the clock is checked by semguard `clock-orders-nothing`.
  - I18 A restore from R2 that succeeds gives exactly the source's state at the LSN it reports, never a
    state with a missing log taken as nothing to replay, and every point inside the retention window stays
    restorable: a snapshot is complete only once the log to its end is in R2, a restore replays from the
    snapshot's start, and pruning keeps the log after the base's start. Enforced: `src/backup/backup.ts`
    `writeSnapshot`, `restoreFromBackup`, `pruneBackups`, and every instance files its backups under the
    shard's name even when the runtime starts it without one (`ShardBase.shardName`, `src/shard/base.ts`);
    modelled in `specs/backup-restore.spock`; checked, with every other feature running under faults, by the
    cluster simulation (`test/sim/`), which restores every shard at the end of each seed.
  - I19 A cluster restore's copies, whatever points of their logs each stops at within `MAX_CLOCK_SKEW_MS`,
    end with no hold and every transfer either whole or absent, so the audit passes; otherwise they are not
    promotable. Enforced: `src/operator/cluster-restore.ts` (`closeCut`, settling, `auditCopies`); modelled in
    `specs/cluster-restore.spock`.
  - I20 Promoting a restored copy never issues a version twice for different values (the copy's commit
    sequences jump past what the fenced source reported in the fence's transaction) and never leaves two
    shards owning a slot (the source is fenced first). Once no promotion is stored, every slot is owned by the
    shard the map names, whatever order late or repeated fence, unfence and promote calls arrive in: fences
    carry the promotion id, a source refuses a fence and ignores an unfence of a promotion that is over there
    (abandoned or purged), the Directory runs one step at a time and re-reads the promotion after every call,
    and a copy takes over only for the promotion in progress for it, only as the restore it was planned from,
    and never once it has been told the promotion is abandoned; if one took over while the promotion was
    being abandoned, the Directory has the others forget the abandonment (`reopenPromotion`) and carries
    on, and a late retry of that abandonment's end (it carries the abandonment's round) is ignored. A
    promotion whose sources are not all fenced within `PROMOTION_FENCE_DEADLINE_MS` (a slot holding a
    multi-slot transaction's part being decided, a source out of reach) is abandoned: the row is marked, the
    fencing step moves on to activating only while it is not (checked by semguard
    `promotion-activates-unmarked`), and every source is unfenced before the row is deleted, so the sources
    fenced first do not stay unavailable for ever (modelled in `fence_deadline` and `no_fence_deadline`;
    test/shard/promotion.test.ts). Enforced: `src/shard/promotion.ts`,
    `Shard.fenceForPromotion`, `unfenceAfterPromotion`, `purgeAfterPromotion`, `endPromotion`, `reopenPromotion`, `promoteCopy`,
    `src/directory/promotions.ts` (`advancePromotion`, `checkCopies`, `abandonPromotion`, `abandonFencing`); modelled in
    `specs/promotion.spock`, and the commit beside a change of placements in
    `specs/promotion-commit.spock`; checked by
    semguard `clock-orders-nothing` (no version from `Date.now()`). A copy is promoted only while the state it
    holds is younger than the retention window, counted from when its source replaced it
    (`restoredReplacedAt`, recorded at the restore): a live shard deletes a large value's R2 object
    `BLOB_GRACE_MS` after replacing it without asking the inert copy, so an older copy could serve keys whose
    bytes are gone. The Directory refuses to plan such a promotion, and a copy refuses to take over a day
    later, a day before the first deletion (`src/shard/promotion.ts` `staleCopyRefusal`, `Shard.promoteCopy`,
    `checkCopies`); a copy restored by code from before the time was recorded is refused. With the export
    on (A7), the source marks the history the promotion discarded on its stream (a `superseded` record
    per slot, or for every slot in a cluster promotion, at an LSN above all of it), so a consumer that drops
    it rebuilds the promoted state.
  - I84 Keys are put back (`POST /admin/restore-keys`) only from a copy that speaks for them by the
    current map: a key a tenant placement holds only from a copy of that placement's shard; any other key
    only from a copy of a shard of the main map, never of a placement's shard. Which main-map shard is not
    checked: a copy taken before a rebalance still speaks for the slots it owned then, and a key whose slot
    a copy did not own is skipped and listed, not deleted. A copy of a placement's shard holds its slots
    whole, so it would read a key outside the placement as absent and delete it, and the slot's shard
    would do the same for a placed key; such a request is refused whole (`invalid_request`) before any
    read. Enforced: `src/operator/restore-keys.ts` `requireCopySpeaksFor`, `src/cluster/shard-map.ts`
    `copySpeaksFor`; tested by test/operator/restore-keys.test.ts ("restoring keys around a tenant
    placement": the slot owner's copy refused for placed keys, the placement's copy refused for keys
    outside it).
- sinks: R2 backups, R2 large-value objects (trash), shard replacement, shard map, runtime config, the
  optional export stream (A7).

### S6 TypeScript client

- paths: `client/src/**`
- reached by: P4 (through an application)
- input: keys, account ids, values, options passed by the application
- invariants:
  - I12 Keys and ids are percent-encoded into the path. Enforced: `client/src/index.ts`; checked by semguard
    `client-encodes-paths` (a path interpolates only `segment(...)` and `keyPath(...)`). The token, keys and
    ids go to stratadb only: no redirect is followed (`redirect: "manual"`, a redirect is a `bad_response`
    error; checked by semguard `client-requests-no-redirect`), a plain `http:` URL is refused but to this
    machine, and a URL with a user name or password is refused. An error the client makes never quotes
    what a caught error says (the platform's `URL`, `Headers` and `Request` errors quote the token, a key, a
    URL's password; a transport failure's can quote the URL, and a caller's own `fetch` can say anything):
    it names the bad input without its value, and a transport failure by its error's name; checked by
    semguard `client-errors-quote-no-input`. An answer is read up to `MAX_RESPONSE_BYTES` (64 MiB).
  - I13 Retries reuse one idempotency key per call, and `outcomeUnknown` is true after any answer (or none)
    that a write may have outlived: every 5xx but the four refusals that change nothing, no answer, and a
    success that is not JSON, and an answer whose body broke off or stalled past the attempt's time limit
    (a StrataError "network" or "timeout", retried under the same key like a lost connection). A request the
    client cannot build (a key with a lone surrogate, a key too large for any batch) is never sent. Enforced:
    `client/src/index.ts`; that every retried write (a key's PUT or DELETE, a commit, a transfer) sends an
    `idempotency-key` is checked by semguard `client-encodes-paths`, and that `StrataErrorCode` names every
    server error code by `error-codes-complete`, and that a body is read only in `readBody`, under the time
    limit and with its failures mapped, by `client-bodies-typed` (also a body iterated, piped or read through `.call`). The client never writes to the application's console
    (semguard `console-only-in-log`).
- sinks: the HTTP request to stratadb.

### S7 CI

- paths: `.github/workflows/ci.yml`, `.github/workflows/client.yml`, `.github/dependabot.yml`, `.npmrc`
- reached by: P6
- input: PR code, including changes to the workflow file itself
- invariants:
  - I14 GitHub Actions checks and publishes the client, nothing else: `ci.yml` runs `npm run check` on pull
    requests and pushes to `main` on GitHub-hosted runners, with a `contents: read` `GITHUB_TOKEN` and
    checkouts that keep no credentials. No workflow deploys or talks to Cloudflare, and the repository
    holds no Actions secrets, so a pull request (forks, branches of this repository and Dependabot alike)
    has nothing to steal. The rollback job (V4) runs the previous release's code from git in the same
    job, with the same token and no secret. Enforced: `.github/workflows/ci.yml` (`permissions`,
    `persist-credentials: false`, no `secrets.` reference), approval for fork pull requests,
    docs/deploying.md "Continuous integration"; checked by test/repo/repo-config.test.ts (every action
    pinned by its commit, every job bounded in time, no credentials kept, no secret, only a read token).
  - I15 Only `main` can publish the client: `client.yml`'s publish job runs in the `npm` environment,
    whose deployment-branch rule admits only `main`, and npm's trusted publisher accepts only that
    repository, workflow and environment. It holds no npm token (OIDC, `id-token: write` on that job
    only) and publishes only after the check passes. That job installs with `npm ci --ignore-scripts`, so
    no dependency's install script runs while it holds `id-token`; `.npmrc` (`ignore-scripts=true`) keeps
    them off in every other install too, CI's included. Enforced: `.github/workflows/client.yml`,
    the `npm` environment's settings, the package's trusted-publisher settings on npmjs.com; that every job
    holding `id-token: write` installs without scripts is checked by `test/repo/repo-config.test.ts`.
  - I22 A deploy by hand to a deployment that holds real data ends with the read-only smoke test only:
    the full smoke test, the load test and the README tour, which write data, run only against
    `npm run dev` or a throwaway deployment. Enforced: docs/deploying.md "Rules", docs/runbook.md
    "Deploying"; `scripts/load.mjs` (`LOAD_CONFIRM`) and `scripts/readme-tour.mjs` (`TOUR_CONFIRM`) refuse
    any host but a local one unless the variable repeats its host name: that confirmation is the guard.
- sinks: none outside GitHub: the job's output and status.

### S8 MCP endpoint

- paths: `src/routes/mcp.ts`, `src/routes/mcp-tools.ts`, `src/routes/mcp-tool-kit.ts`, `src/routes/mcp-resources.ts`, `src/routes/mcp-prompts.ts`, `src/routes/data.ts`
- reached by: P2, P3 (through an AI agent holding their token); P1 only as far as S1 lets it
- input: one JSON-RPC message per `POST /mcp`: a tool's name and arguments
- invariants:
  - I26 `/mcp` adds a protocol, not a way in. It is routed by `route` after the same guards as every
    data route (I1: rate limit, bearer token, residency): it takes a data token (the admin token answers
    401, I2), and one MCP request is one tool call, counted once by the rate limit. A tool call becomes a
    request for an existing data route (method, path with each key or id percent-encoded, query, body,
    and only the headers that route reads: the caller's `Authorization`, the content type and the tool's
    own `Idempotency-Key`, conditions, TTL and dry-run header; none of the caller's other headers), answered in-process by
    `handleData` with the caller's client and scope, after `refuseWritesWhenReadOnly` checked that request
    (so read-only mode refuses a write tool and answers a read tool). So every validation and scope check
    (I5, I7, I9, I21, I23) is the data route's own, there is no `fetch` (G3), no path to `/admin` (I11)
    and no new path to a Durable Object. Tool arguments are checked against the tool's schema first, and
    never logged (G1): the log line names the tool and the status. A browser request from another origin
    is refused (DNS rebinding). A resource read (`resources/read`, `src/routes/mcp-resources.ts`) is made
    the same way, as a GET of the data route its URI names; `resources/list` lists only the scope's own
    key prefixes; prompts (`src/routes/mcp-prompts.ts`) are text and call nothing; there are no
    subscriptions. Enforced: `src/index.ts` `route`, `src/routes/mcp.ts`
    (`answerMcp`, `innerRequest`, `dataRoute`), `src/routes/data.ts` `handleData`; checked by semguard
    `mcp-reaches-data-routes-only` (no MCP module names a module that reaches an object, R2 or the cache, or
    a handler but `handleData`, which mcp.ts calls only after the read-only gate and the tools' files
    (`mcp-tools.ts`, `mcp-tool-kit.ts`) never; `handleData` is called nowhere else but `route`, and routes neither `/admin` nor `/mcp`), `admin-token-routes` (neither module reaches an
    operator action), `authenticated-routes`, and by test/routes/mcp.test.ts.
- sinks: the data routes (S2, S3, S4), through `handleData`.

### S9 Dry runs, attribution and undo

- paths: `src/worker/dry-run.ts`, `src/shard/base.ts`, `src/shard/data-rpcs.ts`, `src/routes/data.ts`, `src/routes/undo.ts`, `src/routes/kv.ts`, `src/worker/clients.ts`
- where: `src/worker/dry-run.ts`, `src/shard/base.ts` (`rehearse`), `src/shard/data-rpcs.ts` (`dryRun*`),
  `src/routes/data.ts` (`refuseWritesWhenReadOnly`), `src/routes/undo.ts`, `src/routes/kv.ts`
  (`listChanges`), `src/worker/clients.ts` (`validateClientName`), the write paths of S2 to S4
- reached by: P2, P3
- input: the `X-Stratadb-Dry-Run` header; `GET /kv-changes?by=`; `POST /kv-undo` (cursors, a prefix
  and a client name, or keys)
- invariants:
  - I27 A dry run writes nothing and checks everything the write checks. A data route with a dry run
    (`hasDryRun`: `PUT`/`DELETE /kv/<key>`, `POST /transactions/commit`, `PUT /ledger/accounts/<id>`,
    `POST /ledger/transfers`, `POST /kv-undo`) calls, on a dry run, only the Shard's `dryRun*` RPCs, which
    run the write's own code in a transaction they roll back (`rehearse`: no row, no change-log record,
    no idempotency record, no hold or prepared part, no alarm armed, no waiter woken); it uploads no R2
    object, calls no coordinator and invalidates no cache entry. The header picks the RPC; the RPC, not
    the header, is what writes nothing, so a read-only client or read-only mode may dry-run (I25): those
    are let through `refuseWritesWhenReadOnly` only for a route with a dry run. A dry-run header on any
    other route, or a value other than `true`/`false`, is refused 400 for every token before routing, so
    no route that does not know the header ever runs a rehearsal for real; an old shard without the RPCs
    answers an infrastructure error, never a write (expand-then-contract). Auth, rate limit, scope and
    validation run as for the write. A dry run is a check at one moment, not a reservation; one across
    shards or slots checks each side without the two-phase commit, so it misses only a refusal the
    coordinator alone would give (a transfer id reused for other accounts while its record lives).
    Enforced: `src/worker/dry-run.ts` `dryRunOf`, `src/routes/data.ts` `refuseWritesWhenReadOnly`,
    `src/shard/base.ts` `rehearse`; checked by semguard `dry-runs-write-nothing` (every `dryRun*` method of
    the Shard rehearses, and neither it nor its closures call `write`, `transactionSync`, the alarm, the
    waiters, the router, a coordinator or storage `put`/`delete`), `data-routes-call-allowed-rpcs` and
    `idempotent-retries` (the `dryRun*` RPCs are listed), and by test/shard/dry-run.test.ts (every table and
    the alarm unchanged) and test/routes/dry-run.test.ts (a dry run answers what the write then does, for a
    table of writes).
  - I28 Every change names the client that made it, from authentication alone: the client name
    (`ctx.client`; `default` for `API_TOKEN`, `admin` for an operator's restore) is passed by the Worker
    as an RPC argument, never read from a request's body or headers, and recorded in the same transaction
    as the change: `written_by` on key-value versions, prepared parts, holds and ledger entries,
    `created_by` on accounts (migration 30, nullable: rows from before it, and from old code during a
    rollout, have none), carried by slot moves, the change log, backups, restores and the export stream.
    It is shown in the change feed (`by`), ledger entries (`by`) and accounts (`createdBy`). The feed's
    `?by=` filter is validated as a client name and only narrows a prefix the token may already read
    (I5): a scoped client sees other clients' names only on changes under its own prefixes. Enforced:
    `src/routes/kv.ts`, `src/routes/transactions.ts`, `src/routes/ledger.ts`, `src/coordinator/transfers.ts`,
    `src/shard/data-rpcs.ts`; checked by semguard `validated-query-params` (`by`) and by
    test/routes/attribution.test.ts and test/slots/attribution.test.ts.
  - I29 An undo never overwrites a later write and reaches only what the token may write. `POST /kv-undo`
    checks the token's scope over its prefix or every key before any shard call (I5, I7), needs an
    `Idempotency-Key` (stored per client, I6) and is refused for a read-only client or in read-only mode
    unless it is a dry run (I25, I27). It plans each key's value at the feed cursor (the point) and its
    version now, then applies the plan as ONE commit of the existing kind (single slot, or the
    coordinator's two-phase commit, I8) whose reads are every planned key at the version planned: if any
    changed meanwhile nothing is undone and the answer lists those keys. It is not a new protocol, so no
    spock model of its own; `specs/` model the commit it reuses. It reaches back only as far as versions
    are kept (five minutes; `cursor_expired` past that), at most 16 keys a request, never a ledger entry;
    a large value comes back as a fresh copy of its R2 object (a reference belongs to one version), or the
    key is refused when the object is gone. The copies of a commit any send of which had an unknown outcome are
    left to the orphan sweep (I16), as the commit may refer to them. Enforced: `src/routes/undo.ts`; checked by semguard
    `scoped-data-routes`, `data-routes-call-allowed-rpcs`, `idempotency-keys-client-scoped`, and by
    test/routes/undo.test.ts.
  - I85 An undo sent again with the same `Idempotency-Key` changes nothing and answers what the first
    attempt answered. Before planning, the route looks up the first attempt's commit record (the shard's,
    or the coordinator's for one across slots) under the same fingerprint, and answers from the summary
    kept beside it (its keys and outcome, `Idempotent-Replayed: true`), whatever happened to the keys or
    their history since; a record kept by older code, without a summary, falls back to planning again,
    which answers `nothing_to_undo` or `cursor_expired` and writes nothing. The summary is read only for
    the token's own scope (checked first, I5) and its stored key (I6). Enforced: `src/routes/undo.ts`
    `recordedUndo`, `replayAnswer`, `src/kv/kv.ts` `findCommitNote`, `src/coordinator/kv-commits.ts`
    `committedNote`; tested by test/routes/undo.test.ts ("replays ...") and the simulation.
- sinks: shard SQL through the existing write paths; R2 (an undo's copies of large values).

### S10 Leases and work queues

- paths: `src/routes/leases.ts`, `src/routes/queues.ts`, `src/kv/leases.ts`, `src/kv/queues.ts`, `src/kv/keyed.ts`, `src/shard/coordination-rpcs.ts`, `src/shard/data-rpcs.ts`
- where: `src/routes/leases.ts`, `src/routes/queues.ts`, `src/kv/leases.ts`, `src/kv/queues.ts`, `src/kv/keyed.ts`,
  `src/shard/coordination-rpcs.ts`, the fence check in `src/shard/data-rpcs.ts`
- reached by: P2, P3 (agents coordinating through one deployment, possibly through `/mcp`)
- input: a lease or queue name (a key), holder, time to live, fencing token, the fence header
  (`X-Stratadb-Fence`) of a key-value write or commit; a queue item's value, delay, attempts, item id,
  claim token, visibility timeout; idempotency key
- invariants:
  - I30 A fencing token is never issued twice for a slot, and a fenced write is applied only while its
    token holds the lease, unexpired. A token is the slot's next commit sequence (the counter key versions
    come from), which moves with the slot in a slot move, is restored exactly, and jumps past the source's
    in a promotion (I20); a promotion also ends every lease of the slots it takes over, since the restored
    rows name grants the source may have replaced. The fence is checked in the write's own synchronous
    transaction (a dry run's rehearsal checks it the same way; a commit of one slot only; the lease must share the keys' slot, else
    `keys_not_colocated`), so no write lands between the check and the commit; a stale token's renewal,
    release or fenced write is refused with `lease_lost`; a write that replays an earlier, fenced one
    answers as before. A lease name, including the one a fence names, is checked against the token's key
    prefixes like a key (I5) before any shard call. Enforced: `src/kv/leases.ts` (`acquireLease`,
    `requireFence`, `endLeases`), `src/kv/keyed.ts` `nextSeq`, `src/shard/data-rpcs.ts`,
    `src/shard/promotion.ts` `adoptSlots`, `src/routes/leases.ts` `fenceOf`; modelled in
    `specs/lease.spock` (a token per lease reset after a sweep, `token_reset_after_expiry`; a fence blind to
    expiry, `unfenced_write_after_expiry`; a promotion without the jump or keeping the leases), against
    which `spock trace` checks recorded runs of the real rules (test/kv/lease-trace.test.ts), and proved
    for a run of any length (`proved`); checked by
    semguard `scoped-data-routes` (the lease and queue routes check the scope first),
    `data-routes-call-allowed-rpcs` and `idempotent-retries` (every lease and queue write is keyed, so the
    router's retries replay), and `no-await-in-transactionSync`.
  - I31 A queue item is acked at most once, and only by the claim that holds it now: each claim gets a new
    claim token (the slot's sequence again), and an ack, release or extension with a claim that lapsed is
    refused with `claim_lost`, even after the item was handed out again; an item is never lost: a lapsed
    claim makes it visible again, and one claimed `maxAttempts` times without an ack is kept as dead until
    an operator of the queue requeues or deletes it. An ack, release or extension is refused (`forbidden`)
    for any client but the one that claimed the item, and a lease's release for any but the one that
    acquired it (kept since shard migration 41 as `<token>:<client>`; one written by older code binds
    nothing): tokens are sequence numbers, and a suspended client may still let go of its own claims and
    leases, so not of another's. Both move with their slot. Items are handed out in the order of their ids (the
    sequence), never of a clock. A queue lives in one slot, so it moves, is backed up and restored with
    it; a queue holds at most 10,000 items (`queue_full`). An enqueue under the client's idempotency key
    happens at most once while its record lasts (24 hours). Enforced: `src/kv/queues.ts`
    (`claimItems`, `ackItem`, `releaseItem`, `claimedWith`); modelled in `specs/queue.spock` (a late ack
    accepted, `late_ack_accepted`; an ack that keeps the item; a lapsed item never claimed again), proved
    for any number of attempts (`proved`) and checked against recorded runs of the real rules
    (test/kv/queue-trace.test.ts).
- sinks: shard SQL (`leases`, `queue_items`, `kv_commits`).

### S11 Guard rails for agents: approvals, budgets, minted tokens

- paths: `src/worker/clients.ts`, `src/coordinator/approvals.ts`, `src/routes/ledger.ts`, `src/routes/admin.ts`, `src/budget/budget.ts`, `src/worker/budget.ts`, `src/routes/data.ts`, `src/worker/delegation.ts`, `src/routes/tokens.ts`, `src/worker/auth.ts`
- where: `src/worker/clients.ts` (a client's `policy`), `src/coordinator/approvals.ts` (`propose`,
  `decideApproval`, `listApprovals`, `transferStatus`), `src/routes/ledger.ts` (`postTransfer`,
  `getTransfer`), `src/routes/admin.ts` (`/admin/approvals`), `src/budget/budget.ts` (the Budget object),
  `src/worker/budget.ts`, `src/routes/data.ts` (`gatedWrite`), `src/worker/delegation.ts`,
  `src/routes/tokens.ts`, `src/worker/auth.ts`
- reached by: P2, P3 (an AI agent holding their token, or a token minted from it); P5 for the decisions
- input: a transfer over a client's approval threshold; any write or transfer of a client with a budget;
  `POST /tokens`, `GET /tokens`, `DELETE /tokens/<id>` and a minted token (`sdbt_...`) on any data route
- invariants:
  - I32 A transfer a client's policy holds for approval moves money only when an operator approves it,
    before it expires, and at most once. It is proposed to its coordinator, which prepares both legs (the
    money is held, I10) and does not decide while the approval is pending. Approve, reject and expiry are
    each a compare-and-set on the approval pending and the attempt preparing, in one synchronous storage
    transaction: exactly one takes effect; an approve at or after the expiry expires it instead; reject
    and expiry decide the attempt abort in the same step, so its holds are released by the ordinary
    abort. A rejected or expired record binds its transfer id until it is purged (a retry answers
    `approval_refused`), so the same id cannot be proposed again to wait for a friendlier decision. Only
    the admin token decides: `/admin/approvals` is behind the admin token (I2) and no data route, MCP tool
    or minted token reaches `decideApproval`. The proposing client's own token cannot approve its own
    transfer. Approval ids name the coordinator object and are otherwise random: they leak no transfer or
    account id. Enforced: `Coordinator.propose`, `decideApproval`, `refuseApproval`, `recover`; modelled in
    `specs/approval.spock` (one decision; money moves at most once and only on an approval given in time;
    a refused transfer moves nothing and holds nothing once settled; the bugs of an approve that ignores
    the expiry and of decisions without the compare-and-set); checked by semguard
    `approvals-decided-by-operators`, `admin-token-routes` and `admin-decisions-refuse-read-only` (an
    approval is refused in maintenance mode; a rejection still goes), and by
    test/coordinator/approvals.test.ts (races of approve, reject and expiry) and
    test/routes/guard-rails.test.ts.
  - I33 A minted token is never more powerful than the token that minted it, and never mints. Its scope is
    checked to be within its minter's when it is minted (key and account prefixes each under one of the
    minter's, ledger access no higher, read-only if the minter is) and again on every request; its budget
    figures are at most the minter's, and it counts against the minter's budget too. It authenticates as
    its client (its client's rate limit, idempotency keys, approvals), with its client's policy but
    `delegation` false: it cannot reach `/tokens` (no chains), and it cannot decide approvals (I32). It is
    stored only as a SHA-256 hash, compared in constant time (I3, I4), in Workers KV under its client's
    name with the client record's id (I87): deleting the client (which also deletes its minted
    tokens' records), creating it again, revoking the token or its expiry (at most 24 hours) ends it, each
    within the KV and cache propagation a client token's revocation has. `API_TOKEN` has no policy and
    cannot mint; an OIDC token cannot mint either (`requireMintingCredential`), since a child would outlive
    it and the issuer or key it was trusted by, and lists or revokes only when its client allows delegation.
    A scope too long for the KV metadata a listing reads is read from the token's record instead. A mint
    that KV refused gives its place under the cap back; one whose outcome is unknown keeps it. Enforced:
    `src/worker/delegation.ts` (`narrowScope`, `scopeWithin`, `budgetWithin`, `clientOfChildToken`),
    `src/worker/auth.ts`; tested by test/worker/delegation.test.ts and test/routes/guard-rails.test.ts.
  - I34 A client's budget fails closed and is checked before its request is routed. Each write (every
    request but a read: leases, queues and `/kv-undo` included, and MCP tool calls, since they reach
    `handleData`; a dry run writes nothing and is not counted) and each transfer's amount
    is reserved in the client's Budget object (and a minted token's own, when it has one) after the
    request is authenticated and before any shard, coordinator, cache or R2 call that could change
    anything (one read comes first for a transfer or a saga with one: the debited account's kind, which
    decides whether this token may debit it at all); over the limit, the
    request is refused (429 `budget_exceeded`, nothing done). If the Budget object cannot be reached, a
    budgeted client's request is refused (503 `unavailable`); a client without a budget never reserves
    there (it reaches its object only for its cached suspension answer and, after the response, its
    activity entry: S13).
    A reservation is given back only when the request is known to have done nothing (a 4xx, a transfer
    refused for a definite reason); an unknown outcome stays counted. A transfer is counted once per
    transfer (its id, accounts and amount: the same id between other accounts is another transfer, and
    counted as one) and window, so retries are not counted twice. Budget windows are fixed UTC hours and days
    and the clock only decides which window a reservation falls in. Enforced: `src/worker/budget.ts`,
    `src/routes/data.ts` (`handleData`, `gatedWrite`), `src/routes/ledger.ts` `postTransfer`,
    `src/budget/budget.ts`; tested by test/budget/budget.test.ts and test/routes/guard-rails.test.ts.
- sinks: the coordinators (S4), the Budget objects, Workers KV (minted tokens' hashes)

### S12 OAuth for MCP clients

- paths: `src/routes/oauth.ts`, `src/worker/oauth.ts`, `src/worker/auth.ts`, `src/index.ts`, `src/routes/admin.ts`
- where: `src/routes/oauth.ts`, `src/worker/oauth.ts`, `src/worker/auth.ts` (`requireConsentToken`,
  `clientOfOAuthToken`'s call), `src/index.ts` `route`, `src/routes/admin.ts` (`/admin/oauth/grants`)
- reached by: P1 (the metadata, registration, the consent page, the token and revocation endpoints); P2, P3 by
  typing their token on the consent page; P8 an MCP client (a hosted agent such as a claude.ai connector)
  holding an OAuth access token; P5 listing and revoking grants
- input: registration metadata (redirect URIs, a name), authorization request parameters (client id,
  redirect URI, PKCE challenge, state, resource), the consent form (a data token, narrowing), token requests
  (code, verifier, refresh token), the `Authorization` header of `/mcp`
- off by default: served only while the runtime configuration's `oauthEnabled` is on (an operator action,
  P5); with it off these paths are routed like any other (401, then 404), no OAuth token is accepted and a
  saga started through a grant takes no step. Turning it off revokes nothing: on again, every grant not
  revoked works again, so a grant is ended for good only by revoking it.
- threats considered:
  - Phishing the consent: an attacker registers a client named like a trusted one and sends a person the
    authorization link. The page names the application as it registered itself and the host it will send
    the person back to, warns to continue only from an application they just started, and the grant is
    bounded by the token they type (never wider, I43). Accepted: a person who types a token for an
    attacker's application delegates it (P2/P3 trusted with their token).
  - Code interception (another app on the redirect URI, logs, referrers): PKCE `S256` is required for every
    client (`plain` and none refused), codes live 60 seconds, are single-use (exactly, I47), bound to the
    client id and redirect URI, and a code presented again revokes what it issued.
  - Token theft: access tokens live an hour, are audience-bound (the origin's `/mcp`, RFC 8707) and open
    nothing else; refresh tokens rotate, and a reused one revokes the grant; only SHA-256 digests are
    stored; nothing is logged.
  - Open redirect: the Worker redirects only to a redirect URI registered for the client, compared whole;
    an unknown client or URI gets an error page. Registered URIs are `https`, or `http` to loopback only.
  - CSRF and login CSRF on the consent form: the form's nonce is single-use and names the authorization
    request (nothing of it is taken from the form), it is bound to a `__Host-`, `HttpOnly`,
    `SameSite=Strict` cookie of the browser that opened it, and a POST with a foreign `Origin` or
    `Sec-Fetch-Site` is refused. There are no ambient credentials to ride: the person types the token.
  - Clickjacking and injection on the consent page: `frame-ancestors 'none'`, `X-Frame-Options: DENY`, no
    script at all (CSP `default-src 'none'`, styles by nonce), every client-supplied value HTML-escaped,
    `form-action` limited to this origin and the client's redirect origin, `Referrer-Policy: no-referrer`.
  - Mix-up: the redirect carries `iss` (RFC 9207), and the metadata says so.
  - Registration spam: rate limited per address before anything (I40), bounded bodies and fields, and an
    unused registration expires in a day. Accepted: within the rate limit, an attacker can make KV writes
    (N1).
  - Token guessing at the consent form: counted per address like any anonymous request (I40); tokens are
    256-bit.
  - Delegation chains: an OAuth token, a minted child token (`sdbt_...`, I33) or a Workers OIDC token is
    refused on the consent page, so a delegation is only ever made from a token the operator issued; the
    admin token is refused there (I2). An OAuth caller cannot mint, list or revoke child tokens
    (`requireDelegation` refuses `auth: "oauth"`), whatever its client's policy says.
  - Dropping the guard rails: a grant stores a scope but no policy. An OAuth caller is held to its client's
    policy as it stands at each request (approvals, I32; budgets, I34), read with the check that the
    client still stands, with `delegation` always false; the consent page offers nothing to loosen.
- invariants:
  - I40 The OAuth endpoints are the only paths besides `/health` served without a bearer token, exactly
    the seven `isOAuthPath` lists, only while `oauthEnabled` is on, each request rate limited per address
    before it is handled, and they reach no data route, R2 object or `/admin` action, and no Durable
    Object but the Budget object of a client that exists (for its OAuth records, through
    `src/worker/oauth.ts`; a code or token naming a client that does not exist reaches none).
    Enforced: `src/index.ts` `route`, `src/routes/oauth.ts` (`OAUTH_PATHS`, `isOAuthPath`, `handleOAuth`);
    checked by semguard `authenticated-routes` (the exception is an `if` on `isOAuthPath` with
    `enforceRateLimit` before `handleOAuth`; `OAUTH_PATHS` holds only those literals; `oauth.ts` reaches no
    other route module and no module of the data or of the Budget object directly) and `admin-token-routes`
    (no operator function), and by
    test/routes/oauth.test.ts ("OAuth off", "rate limits every OAuth request").
  - I41 Codes, access and refresh tokens, form nonces and the consent cookie are stored only as SHA-256
    digests: codes, grants and tokens in the authorizing client's Budget object
    (`src/budget/oauth-records.ts`), form nonces and legacy records under the CONFIG namespace's `oauth:`
    keys, written only by `src/worker/oauth.ts`; tokens come
    from `crypto.getRandomValues` (G7); the token typed on the consent page is checked as a bearer token
    (`requireConsentToken`: constant time, I3) and never stored, echoed or logged; PKCE verifiers are
    compared as digests in constant time. Checked by semguard `kv-writers`, `kv-writers-typed`,
    `constant-time-secret-compare`, `crypto-randomness`, `no-logged-secrets`.
  - I42 An OAuth access token opens only `POST /mcp` of the origin it was issued for, as the client whose
    token authorized it, while OAuth is on, its grant stands (not revoked, not reused), and that client
    still exists as the client it was when it authorized, by its id (so deleting the client, or creating
    it again, revokes every grant, I87). It acts with that client's policy as it stands at each use (approvals,
    I32; budgets, I34: its tool calls reach `handleData`, so writes and transfers are counted and reads are
    not), never with delegation (I33), and its changes name that client (I28). It never opens a data route
    directly, `/tokens`, `/admin` (I2), or another deployment. Enforced: `src/worker/oauth.ts` `clientOfOAuthToken` (`standingPolicy`), `src/worker/delegation.ts`
    `requireDelegation`, called from `src/worker/auth.ts` for
    `scope === "api"` only (semguard `admin-token-routes`), with `oauth` set from the configuration in
    `route`; test/routes/oauth.test.ts.
  - I43 A grant's scope is never wider than the token that authorized it: read-only may only be added, the
    ledger level only lowered, key prefixes only narrowed (each under one of the client's, validated as a
    request's prefix, semguard `scope-prefixes-validated`); account prefixes are the client's. Every MCP
    tool call and resource read with it goes through the data route's own checks (I26). Enforced:
    `src/worker/oauth.ts` `narrowScope`; test/routes/oauth.test.ts ("narrows the scope").
  - I44 A code is redeemed only by the client it was issued to, with the redirect URI it was asked for and
    the PKCE verifier of its `S256` challenge, within 60 seconds, once; a refresh token only by its client,
    once (rotation; a reuse revokes the grant). Enforced: `src/worker/oauth.ts` `redeemCode`,
    `refreshTokens`; test/routes/oauth.test.ts ("token endpoint refusals", "rotates refresh tokens").
    Exact under races (I47), but for legacy records (N12).
  - I47 A code is redeemed, and a refresh token rotated, exactly once, even when requests race: each is
    one synchronous transaction in the client's Budget object that checks the record and marks it used
    with the new grant or tokens (a compare-and-set); a code presented again, or a used refresh token,
    deletes the grant and every token of it in the same transaction. Enforced:
    `src/budget/oauth-records.ts` `redeemCode`, `refresh`; tested by test/routes/oauth.test.ts ("exactly
    once").
  - I48 Revoking a grant (`/oauth/revoke`, `DELETE /admin/oauth/grants/...`), or deleting the client
    (which revokes its grants in the object), is seen by the next request in the isolate that made it,
    and within 10 seconds (`GRANT_CACHE_MS`) by every other: an access token is checked against its grant
    in the object, and an isolate keeps only a positive answer, that long (never a refusal; the isolate
    that revokes, or refuses a reused code or refresh token, clears its own). Enforced: `src/worker/oauth.ts`
    `clientOfOAuthToken`, `revokeGrants`, `src/routes/admin.ts` `deleteClientRoute`; tested by
    test/routes/oauth.test.ts.
- sinks: the clients' Budget objects (OAuth records), Workers KV (CONFIG `oauth:`: registrations, consent
  forms, legacy records), and through I42, the data routes via `/mcp` (S8).

### S13 Kill switch and activity log

- paths: `src/worker/gate.ts`, `src/budget/gate.ts`, `src/budget/budget.ts`, `src/directory/suspensions.ts`, `src/shard/suspensions.ts`, `src/shard/base.ts`, `src/routes/data.ts`, `src/routes/admin.ts`, `src/coordinator/changesets.ts`, `src/routes/activity.ts`, `src/routes/whoami.ts`, `src/routes/mcp.ts`
- where: `src/worker/gate.ts`, `src/budget/gate.ts`, `src/budget/budget.ts` (`gateAdmit`, `gateFinish`,
  `gateRecord`, `gateSuspend`, `gateLift`, `gateSuspension`, `gateActivity`, the hand-over's alarm),
  `src/directory/suspensions.ts` (`setClientSuspension`, `syncSuspensions`), `src/shard/suspensions.ts`
  and `src/shard/base.ts` `writeAs` (the shard's check), `src/routes/data.ts`
  (`handleData`, `gatedWrite`), `src/routes/admin.ts` (change-set approval of a suspended proposer),
  `src/coordinator/changesets.ts` (the apply's ticket, the recovery alarm),
  `src/routes/activity.ts`, `src/routes/whoami.ts`, `src/routes/admin.ts`
  (`/admin/clients/<name>/suspend|resume|activity`), `src/routes/mcp-tools.ts` (`my_activity`)
- reached by: P5 (suspend, resume, read any client's log); P2, P3 and the tokens acting for them (minted
  tokens, OIDC, OAuth: P8) on every data request; their own log on `GET /me/activity`
- input: a client name and optional terms (operator: a reason, a scope, an end); every data request of a
  named client; `cursor`, `limit` (and, for operators, `token`, `grant`, `route`, `outcome`, `since`) of a
  log page
- threats considered:
  - A runaway or compromised agent: suspension refuses its writes, whatever credential of its client it
    holds, at once on every shard the suspension reached (I63) and at the gate of an exact client, and
    its reads within about 10 seconds (I45, N13), without deleting it (its approvals, log and grants stay
    for the investigation). It may still let go of what it holds (release a lease, ack or release a
    claimed queue item, revoke a token it minted), nothing new; a change set it proposed is not applied
    while it is suspended, by the operator's approval or by the coordinator's alarm (I64).
  - A write racing the suspension: it passes its shard's check before the suspension reached the shard,
    and is applied then, or is refused; never applied after, but for the commit of a part prepared
    before, which `suspend` counts (`shards.inDoubt`, I63). On the exact path it is also admitted before
    (it holds a ticket, and `suspend` waits for it) or refused (I45). On a shard the hand-over has not
    reached, the cached path's `effectiveBy` bounds it (N13).
  - A shard that missed the suspension or its lifting: the client's Budget object and the Directory keep
    each change, in order, and their alarms hand it over again until every shard holds it; until then the
    gate stops what it stopped before, and a shard that missed a lifting refuses the client's writes for
    that long (I63).
  - The log as a leak: it holds no key, path, value or account id (I46), and a caller reads only its own
    client's entries, a minted token only its own, an OAuth caller only its grant's (I49).
  - Fabricated or lost history: entries are made only from admitted tickets, by the object; a ticket whose
    answer never comes becomes an entry with an unknown outcome, never a made-up one (I46).
  - The object as a single point: one per client, so a busy client slows only itself; if it cannot be
    reached an exact client's writes are refused (fail closed), and other requests go through on the
    isolate's last answer, or unchecked when it has none (fail open, N13).
- invariants:
  - I45 For a client on the exact path (a write budget, or `exactSuspension` in its policy), no write is
    admitted after `POST /admin/clients/<name>/suspend` answers, and when it answers `drained: true` no
    write admitted before is still running, so none lands after it (one whose outcome was unknown may
    still be settled by a coordinator, as for any client): each of its writes reaches its client's Budget
    object first (`admitWrite`, one synchronous step that checks the suspension, counts the write budget
    and takes a ticket), and an object that cannot be reached refuses the write (503). For every other
    named client, each write and read is refused while suspended by an answer at most 10 seconds old in
    its isolate (N13), and, on every shard the suspension reached, each write at once (I63); `suspend`
    answers `drained: true` once every shard holds it, else `effectiveBy`. Both through `handleData`
    (`gatedWrite`), so MCP tool calls, minted tokens, OIDC and OAuth callers are covered; reads take the
    cached answer on both paths, and only while the client is suspended from everything (`scope:
"all"`). The one exception is letting go: releasing a lease, acking or releasing a claimed queue item,
    revoking a minted token (`isCleanup`). A change set its client proposed is refused approval while it
    is suspended, and is not applied while it is (I64). A suspension with an end (`until`) stops nothing once it has passed, in the object and
    in the isolate alike (the clock decides only whether it stands); deleting the client keeps it, while
    other isolates may still accept the deleted token, and creating a client of that name again ends it; only an
    existing client can be suspended; `GET /whoami` stays open and shows `suspended`, never the reason.
    Only the admin token suspends or resumes (I2). Enforced: `src/worker/gate.ts`, `src/routes/data.ts`
    `handleData`, `src/budget/budget.ts` `gateAdmit`, `gateSuspend`; modelled in `specs/kill-switch.spock`
    (the check and the ticket in two steps, no ticket, the ticket given back before the answer, the drain
    counting before the flag and a lease shorter than a write as bugs); checked by semguard
    `admin-token-routes` (no data route reaches `suspendClient`, `resumeClient`, `clientActivity`,
    `gateSuspend` or `gateLift`) and
    `gated-data-routes` (`handleData` routes nothing before its gate), and by test/budget/gate.test.ts and
    test/routes/kill-switch.test.ts (a racing write is before the suspension and recorded, or refused;
    none lands after).
  - I63 A suspension is handed to every shard before `suspend` answers, and each shard refuses the
    suspended client's writes itself, in the same synchronous transaction as the write (`writeAs`), by
    the client the Worker attributed the request to (`ctx.client`, never a value of the request), from
    an in-memory copy of its table, so a write pays no statement and no call for it. So once the hand-over
    reaches a shard, no write of the client is applied there, on either path, whatever isolate or
    credential sent it: key-value writes and commits, accounts and transfers, the prepare of a
    transfer's leg or of a multi-slot commit's part (refused there as a definite no, so the coordinator
    aborts), leases and queues but for letting go. The one kind that still lands is the commit of a part
    prepared before, whose coordinator decided it: a decided two-phase commit is never undone, so
    `suspend` counts those parts (`shards.inDoubt`) and answers `drained: true` only when every shard was
    reached, none held one, and no ticket is held (on the exact path, the tickets alone decide, as I45).
    A replay of a write applied before is answered (it changes nothing); a dry run is never refused by
    the shard (it writes nothing). The shards target the map's every shard, placement shards included,
    the targets of a slot move or carve under way and a promotion's copies; a move, carve or promotion
    step waits until its targets hold every suspension, so the record survives them, and a restore
    leaves the table in place. A shard the hand-over missed (unreachable, or new) keeps the gate's
    protection, never less: the Budget object retries its hand-over to the Directory from its alarm,
    and the Directory its hand-over to the shards from its alarm, every 10 seconds, until each holds the
    newest version (each change carries a version per client, and a shard keeps only a newer one, so
    a late or repeated hand-over changes nothing). Resuming is handed over the same way, so a shard
    that missed it refuses the client's writes until the alarm reaches it. A change made by code that
    hands nothing over (a release before this one, after a rollback, or a suspension that stood before
    this one) is found by the object's first call after the deploy that names the client (a request of
    the client's, the operator's look at it), which compares the suspension with the one last handed
    over, and handed over from its alarm. A shard tells the Directory which of its rows it holds, so a
    shard whose storage was wiped (a restored copy discarded and restored again) is handed them all
    again: by the operator's next suspend or resume, which asks every shard, and by a promotion, which asks each copy just before it takes over (a copy can be discarded and restored as planned while its promotion runs). A write without a client (from a Worker of the release
    before, during a deploy) is not refused by the shards. Enforced:
    `src/shard/base.ts` `writeAs`, `src/shard/suspensions.ts`, `src/directory/suspensions.ts`,
    `src/budget/budget.ts` `gateSuspend`, `gateLift`, `alarm`; modelled in `specs/kill-switch.spock`
    (`fixed`, `cached`; the check outside the write's transaction, the answer ignoring parts in doubt
    and a drain with no shard as bugs); tested by test/routes/kill-switch-shards.test.ts,
    test/shard/suspensions.test.ts and test/directory/suspensions.test.ts.
  - I64 A change set is applied only while its proposer is not suspended: the operator's approval and
    the coordinator's recovery alarm each take a ticket at the proposer's gate before the commit and
    give it back after (so `suspend` waits for an apply under way, and the entry lands in the proposer's
    log), and the shards refuse its writes once the suspension reached them (I63). An apply refused
    because the proposer is suspended aborts and releases the change set (`conflicted`, failure
    `client_suspended`), unless its commit was already decided, which is finished: a decided two-phase
    commit applies all its writes or none (I8), and undoing it would break that. A gate that cannot be
    reached refuses the apply (it is retried, fail closed). Whether a one-slot commit is in is settled
    for good on its shard (`settleCommitKey`, `src/kv/kv.ts`): its idempotency record, or else a
    stand-in record under its key, with a fingerprint no commit has, so that the commit, should it still
    be on its way (sent before its coordinator was reset, to a shard the suspension has not reached), is
    refused `idempotency_conflict` and writes nothing after the change set was released as
    `conflicted`. The stand-in is an ordinary idempotency record (logged, moved with its slot, kept a
    day, longer than any commit is in flight). Left: during a deploy, a shard from before
    `settleCommitKey` is asked by a dry run instead, which leaves that window open there, as before,
    until the shard holds the suspension (I63). Enforced: `src/coordinator/changesets.ts`
    (`admit`, `settleSuspended`), `src/kv/kv.ts` `settleCommitKey`, `src/coordinator/kv-commits.ts` `settleUndecided`; modelled in
    `specs/changeset-approval.spock` (`fixed`; `approval_races_drain`, `recovery_ignores_suspension`,
    `ticket_only` and `shard_check_only` as bugs); tested by test/routes/changesets.test.ts ("a proposer
    suspended after the operator's check", a late commit refused).
  - I46 An activity entry holds only `ActivityFacts` and its outcome: a fixed route name (`routeNameOf`),
    method, status, error code, the request id, the caller's well-formed `x-request-id`, a `logRef` of a
    valid `Idempotency-Key`, the credential kind, a minted token's or grant's id and a key count; the
    object keeps only those fields of what it is handed (`factsOnly`). It is made only by the object: from
    a ticket it admitted, once (`gateFinish`), or as an unknown outcome when the ticket lapses (exact
    path), or from the one record sent after a response (`gateRecord`, cached path; lost, never repeated,
    if it does not arrive); a repeat of the newest entry without an `Idempotency-Key` adds to its count
    instead of a new entry; at most 10,000
    entries and 30 days are kept; it is ordered by its own sequence, never by the clock. Enforced:
    `src/worker/gate.ts` `factsOf`, `src/budget/gate.ts`; tested by test/budget/gate.test.ts and
    test/routes/kill-switch.test.ts.
  - I49 `GET /me/activity` answers only the caller's own client's entries: a minted token's own, an OAuth
    caller's grant's; `API_TOKEN` none. An operator reads any client's with the admin token only.
    Enforced: `src/worker/gate.ts` `callerActivity`; tested by test/routes/kill-switch.test.ts.
- sinks: the Budget objects

### S14 Change sets and key schemas

- paths: `src/routes/changesets.ts`, `src/coordinator/changesets.ts`, `src/coordinator/coordinator.ts`, `src/routes/admin.ts`, `src/worker/scope.ts`, `src/worker/clients.ts`, `src/worker/schemas.ts`, `src/core/json-schema.ts`, `src/core/safe-regex.ts`, `src/core/json-diff.ts`, `src/routes/schemas.ts`, `src/routes/kv.ts`, `src/routes/transactions.ts`, `src/routes/undo.ts`
- where: `src/routes/changesets.ts` (`POST /changesets`, `GET /changesets/<id>`),
  `src/coordinator/changesets.ts` (`ChangesetEngine`), `src/coordinator/coordinator.ts` (`proposeChangeset`,
  `changesetStatus`, `changesetForReview`, `listChangesets`, `decideChangeset`, the alarm),
  `src/routes/admin.ts` (`/admin/changesets`, `/admin/schemas`), `src/worker/scope.ts`
  (`requireDirectWrites`), `src/worker/clients.ts` (a policy's `requireChangesets`), `src/worker/schemas.ts`,
  `src/core/json-schema.ts`, `src/core/safe-regex.ts`, `src/core/json-diff.ts`, `src/routes/schemas.ts`
  (`GET /schemas`), `src/routes/kv.ts`, `src/routes/transactions.ts`, `src/routes/undo.ts`
- reached by: P2, P3 (an AI agent staging writes, following its change sets, reading schemas, writing values
  that are checked); P5 for the decisions and for storing schemas
- input: a change set's writes and `ttlSeconds`; a change set id; a decision's `note`; a schema (JSON, up to
  16 KiB) and its prefix and mode; every value written under a schema's prefix
- threats considered:
  - An agent approving its own change set, or reaching a decision through an MCP tool or a minted token:
    decisions are admin-token routes only (I50).
  - An approval overwriting a write made after the change set was staged (a lost update the reviewer never
    saw): the commit is conditioned on every staged version (I51).
  - An approval applied twice (a retried request, the alarm and the request at once): the commit has one
    idempotency key, that no client can send (I51).
  - Writing around review: through another route (a commit, an undo, MCP tools) or under a key the token's
    scope does not allow (I52).
  - Reading another client's change set by guessing its id: ids are random, and the coordinator answers
    only its client's (I52).
  - A malicious or careless schema stalling writes (catastrophic regular expressions, huge schemas): every
    check is bounded (I54).
  - A schema that looks stricter than it is (an ignored keyword): unsupported keywords are refused when it
    is stored (I53).
  - Leaking values through errors or logs: violations name a JSON Pointer and a keyword, never the value;
    nothing of a value, a key or a prefix is logged (G1).
- not considered a boundary: a schema guards data quality against an agent's mistakes, not access. The
  operator's `restore-keys` and an undo (which puts back what was accepted before) are not checked
  (docs/api.md, "Key schemas").
- invariants:
  - I50 A change set is decided only by the admin token, and exactly once. `/admin/changesets` is behind
    the admin token (I2); no data route, MCP tool or minted token reaches `decideChangeset`,
    `changesetForReview` or `listChangesets`. Approve, reject and expiry are each a compare-and-set on the
    state still `pending`, in one synchronous storage transaction: exactly one takes effect; an approve at
    or after `expiresAt` expires the change set instead. An approval is refused in maintenance mode and
    when a value fails its key's schema as it is now. Enforced: `ChangesetEngine.decide`, `recover`;
    `src/routes/admin.ts` `decideChangesetRoute`; modelled in `specs/changeset.spock` (one decision; an
    approve after the expiry and decisions without the compare-and-set as bugs) and, step by step against
    a suspension, a rejection and a write to a staged key, in `specs/changeset-approval.spock`; checked by
    semguard `approvals-decided-by-operators`, `admin-token-routes`, `data-routes-call-allowed-rpcs`,
    `admin-decisions-refuse-read-only`, and by test/routes/changesets.test.ts and test/coordinator/changesets.test.ts (racing decisions).
  - I51 An approved change set's writes are applied at most once, all or none, and only if every key is
    still at the version its diff showed (absent where it was absent, and never written since: a key created
    and deleted again counts as changed): ONE commit (on one shard, or a
    multi-slot commit of the coordinator, I8), with a read condition per key, under the idempotency key
    `@@changeset:<id>` that no client can send (`idempotency-keys-client-scoped`). Otherwise the change set
    ends `conflicted` and nothing is written; so does one whose proposer's credential no longer stands
    when it is applied (`credentialStanding`, the check a saga's step makes, I75; kept since coordinator migration 14,
    none for one staged before). One an OAuth grant proposed is never held for OAuth to come back: while
    `oauthEnabled` is off its approval is refused (403 `forbidden`) and decides nothing
    (`approvalRefusal`), and one approved before is settled at once (`settleRefused`: applied if its commit is
    in already, else `conflicted`). A lapse is looked for first, so a deleted client's or revoked grant's ends
    `conflicted`, OAuth on or off. A credential that cannot be checked, or an unknown outcome, leaves it `approved` for the alarm, which
    repeats the same commit (replayed if it was applied). Only for 23 hours from the approval
    (`CHANGESET_RESEND_LIMIT_MS`, an hour less than a shard keeps the commit's record): after that a commit
    applied and forgotten would be refused by its own writes and told as `conflicted`, so nothing is sent or
    settled any more and the change set ends as one that cannot be confirmed, below, every version null. A commit across slots that the coordinator
    answers `transaction_not_prepared` (decided, but the record of some part gone: purged, or lost to a restored copy rolled back before its prepare) is not sent again: the
    change set ends `applied` with that `failure` and a null version for each key of a part whose record is gone (some parts or all), for the operator to check those keys; a resume that finds the stand-in record of a release while the client was suspended (I64) ends it `conflicted` with `client_suspended`. The writes are attributed to the proposing
    client (I28). A key staged absent is held on its shard from the snapshot it was read at (`readKeysHeld`;
    a branch's at its freeze, `holdProposed`): while the hold stands, garbage collection keeps every version
    of it written after that snapshot, and the commit's read condition carries the snapshot (`KvRead.since`)
    and refuses a key with a version above it. Without the hold (a slot moved since, or past it), the
    commit refuses once the slot's floor is above the snapshot, as such a version may have been collected
    (kv.ts `writtenSince`). Enforced: `ChangesetEngine.apply`, `commit`; modelled in `specs/changeset.spock` (writes
    applied at most once and never over a later write; the bugs of a commit without version conditions,
    of a double approval and of a commit sent after its record may be gone); tested by test/routes/changesets.test.ts ("conflicts ...", "keeps a
    staged-absent key's tombstone ...", "applies over a staged-absent key never written ..."),
    test/routes/branches.test.ts ("never applies over a base key written and deleted again ...") and
    test/coordinator/changesets.test.ts ("applies it once", "ends applied, with the failure", "a change set
    an OAuth grant proposed", "a change set whose commit's record may be gone").
  - I52 A client whose policy names `requireChangesets` writes under those prefixes only through a change
    set: `PUT` and `DELETE /kv/<key>`, `POST /transactions/commit` and `POST /kv-undo` (its prefix, keys and
    planned changes) refuse with `changeset_required` before any shard call, and MCP tool calls reach those
    routes. Staging checks every key against the token's scope (I5) and is refused for read-only clients
    and in maintenance (I25), before any coordinator or shard call; a dry run reaches no coordinator.
    `GET /changesets/<id>` answers only the calling client's own change set (404 otherwise), and checks its
    keys against the token's scope before answering. Enforced: `src/worker/scope.ts`
    `requireDirectWrites`, `src/routes/changesets.ts`, `ChangesetEngine.view`; checked by semguard
    `scoped-data-routes`; tested by test/routes/changesets.test.ts ("requireChangesets", "shows a client
    only its own").
  - I53 Key schemas are stored only by the admin token (`PUT`/`DELETE /admin/schemas`, the CONFIG key
    `key-schemas`, written only by `src/worker/schemas.ts`), only after they compile: an unsupported keyword
    is refused, never ignored. Every key-value write path checks values before any shard call or R2
    upload: `PUT /kv/<key>` (with its content type; a large value up to 1 MiB, a larger one refused),
    every write of a commit, a change set when staged and when approved, and their dry runs. If the
    schemas cannot be read and the isolate has no copy, writes fail closed (503 `unavailable`). A
    violation answers 422 `schema_violation` naming the key, a JSON Pointer and a keyword, never the value.
    A candidate (warn mode) never refuses and never lifts an enforced schema: the two are looked up apart.
    `GET /schemas` lists only schemas whose prefix overlaps the token's key prefixes. Enforced:
    `src/worker/schemas.ts` (`saveSchema`, `loadSchemas`, `checkValues`, `schemaVisible`),
    `src/routes/kv.ts` `requireSchema`, `src/routes/transactions.ts` `postCommit`,
    `src/routes/changesets.ts`, `src/routes/admin.ts`; checked by semguard `kv-writers`,
    `kv-writers-typed`, `admin-token-routes`; tested by test/routes/schemas.test.ts.
  - I54 Checking a value against a schema takes bounded time and memory whatever the schema and the
    value: a schema has at most 1,000 nodes, 32 levels and 256 `enum` entries, 16 KiB of JSON, and no
    keyword combines schemas, so each part of a value meets at most one schema node; a `pattern` is
    matched by a Thompson NFA of at most 512 states (`src/core/safe-regex.ts`: no backtracking, so
    `(a+)+$` is linear), within a work budget per value; values are walked iteratively, and at most 20
    violations are kept. The review's field-level diff is bounded likewise (32 changes, 10,000 steps).
    Enforced: `src/core/json-schema.ts`, `src/core/safe-regex.ts`, `src/core/json-diff.ts`; tested by
    test/core/json-schema.test.ts ("match catastrophic patterns in linear time", "is bounded").
- sinks: the coordinators (S4), the shards through one commit (S3), Workers KV (CONFIG `key-schemas`)

### S15 Search and change push

- paths: `src/routes/search.ts`, `src/worker/scope.ts`, `src/routes/mcp.ts`, `src/routes/backup.ts`, `src/directory/feeds.ts`, `src/directory/feeds-store.ts`, `src/backup/feeds.ts`, `src/backup/search-index.ts`, `src/backup/push.ts`, `src/backup/feed-bindings.ts`, `src/shard/feed-rpcs.ts`, `src/shard/promotion-rpcs.ts`, `src/shard/slot-rpcs.ts`, `src/backup/changelog.ts`
- where: `src/routes/search.ts` (`POST /search`), `src/worker/scope.ts` (`requireSearchScope`),
  `src/routes/mcp-tools.ts` (`search`), `src/routes/backup.ts` (`/admin/search`, `/admin/push`: `handleFeedAdmin`),
  `src/directory/feeds.ts`, `src/directory/feeds-store.ts`, `src/backup/feeds.ts`, `src/backup/search-index.ts`,
  `src/backup/push.ts`, `src/backup/feed-bindings.ts`, `src/shard/feed-rpcs.ts` (`applyFeeds`, `searchText`,
  `searchCheck`, `feedStatus`, the alarm's `runFeeds`), `src/shard/promotion-rpcs.ts` (superseded markers),
  `src/shard/slot-rpcs.ts` (imports not pushed), `src/backup/changelog.ts` (`truncateLog`)
- reached by: P2, P3 and the tokens acting for them (a search: a read); P5 (the settings); the shards' alarm
  (indexing, embedding, sending)
- input: a search's `query`, `prefix`, `mode` and `limit`; an operator's prefix and `{ text, embed }` or
  `{ values }`; the change log and the values committed under the prefixes
- threats considered:
  - A token reading through the index what it may not read: keys outside its prefixes, deleted or expired
    values, values it could read once; or learning about keys outside its scope from the scores, the order
    or the index's lag (I55), or from a query's time (N14).
  - Query injection: FTS5 syntax in a query (`NEAR`, column filters, `*` on everything) or a query that
    makes the index work without bound (I55).
  - A data token or an MCP tool turning a feed on, choosing what is indexed or pushed, or where (I56).
  - The push losing or reordering a change silently: a send that fails, a backlog the shard cannot keep, a
    record trimmed from the log, a promotion that discards history the queue already had, a slot move
    that pushes a change twice (I57).
  - Values leaving for a service or a region the operator did not choose; a deployment without the feeds
    paying for them (I58, I59).
  - A suspended client: its writes are refused before routing, so never indexed or pushed; its searches
    are reads, refused while it is suspended from everything (I45).
- invariants:
  - I55 A search answers only keys the token may read, as they are now. Before any shard, Workers AI or
    Vectorize call, `requireSearchScope` reduces the request to prefixes inside the token's key prefixes
    (`prefix`, when given, must lie inside one: 403 otherwise); the shards are asked only for those ranges,
    and Vectorize is queried with a key range filter of each. Every hit, text or vector, is then checked
    against the data by `searchCheck` on the slot's owner: live, unexpired, still under an indexed and
    asked prefix, with its current version; anything else is dropped. Nothing the answer holds depends on
    a key outside the scope: a text hit is scored from its own text alone (never bm25, whose weights come
    from the whole index), the candidates ranked are the first by key within the scope's ranges, ties go
    by key, and `index` counts only the scope's keys (`searchProgressIn`); what remains is timing (N14).
    A snippet is shown only from the version the index read. A search is a read: through
    `handleData`, so the kill switch (I45) applies, and it writes nothing. The query is reduced to at most 16 words, each quoted for FTS5 (no operator gets through),
    and `limit` to 50. A search refused because no index covers its scope may be refused again by the
    Worker without asking the shards (`src/worker/search-coverage.ts`), after the scope is applied and
    for the same mode and prefixes only: what it reuses is the operator's settings, never data, and only
    while the published settings still cover nothing there, for at most 30 seconds after the shards
    refused. Enforced: `src/worker/scope.ts` `requireSearchScope`, `src/routes/search.ts`,
    `src/backup/search-index.ts` `ftsQuery`, `src/shard/feed-rpcs.ts` `searchCheck`; checked by semguard
    `scoped-data-routes`, `data-routes-call-allowed-rpcs`; tested by test/routes/search.test.ts ("never
    shows a token a key outside its scope", "tells a token nothing of keys outside its scope", "passes the
    kill switch") and test/backup/search.test.ts ("escapes the query", "answers the current version, never
    a deleted or expired key", "scores a hit from its own text", "gives a snippet only from the version it
    indexed").
  - I56 Only the admin token sets the feeds: `/admin/search/<prefix>` and `/admin/push/<prefix>` (I2); no
    data route, MCP tool or minted token reaches `setFeedPrefix`, `getFeeds`, `applyFeeds` or `feedStatus`.
    The Directory keeps the one copy and hands it to the shards (and to a move's target and a promotion's
    copies before they serve). Enforced: `src/routes/backup.ts`, `src/directory/feeds.ts`; checked by
    semguard `admin-token-routes`, `data-routes-call-allowed-rpcs`; tested by test/routes/search.test.ts
    ("take the admin token only") and test/directory/feeds.test.ts.
  - I57 The push never loses a change silently. Every change committed under a pushed prefix while the push
    is on in its shard (a prefix set and a queue bound) is sent at least once, in its slot's commit order (each message
    carries its slot and sequence), or is inside a `gap` message's range (the backlog passed its bound, or
    the log lost records): the cursor moves only past what was sent or reported. A change imported by a
    slot move is not pushed again (its source pushed it); after a promotion, a `superseded` message per
    slot gives the highest sequence of the discarded history, so a consumer ignores it and rereads the
    slot. A shard has the settings before it serves a slot: a move's target before it imports, a
    promotion's copies before each step, whether the alarm or the operator's request runs it
    (`src/directory/feeds.ts` `requireFeedsAt`; tested by test/directory/feeds.test.ts, and the cluster
    simulation, `test/sim/`, checks the index against the data after every seed).
    Enforced: `src/backup/push.ts` `pushBatch`, `capPushBacklog`, `src/shard/feed-rpcs.ts`
    `runPush`, `src/shard/promotion-rpcs.ts`, `src/backup/changelog.ts` `truncateLog` (keeps what is not
    yet pushed); modelled in `specs/push.spock` (a cursor moved before the send, a silent cap, a consumer
    without sequences, imports pushed, an unmarked promotion and a superseded marker without a floor as
    bugs); tested by test/backup/push.test.ts.
  - I58 The feeds' values go only to the operator's bindings: Workers AI, the Vectorize index and the queue
    named in `cloudflare.config.ts`, read only in `src/backup/feed-bindings.ts`, never a URL (G3); nothing
    a request sends names another. With `JURISDICTION` set they are not used unless
    `FEEDS_LEAVE_JURISDICTION` repeats it (the text index stays in the shard, in the jurisdiction).
    Pushed values past 32 KiB, and large values, are sent as `{ large: true, size }`, never their
    contents. Log lines and metrics of the feeds carry counts and shard names only, failures by the error's
    name (G1). Enforced: `src/backup/feed-bindings.ts`; checked by semguard `feed-bindings-confined`,
    `no-outbound-requests`, `log-fields-flat`.
  - I59 Off by default, and free when off: until the operator sets a prefix, the Directory calls no shard
    for the feeds (its alarm reads one row), a shard's write path does nothing more (no extra statement,
    no call), its alarm reads three one-row tables (and scheduling it two), and no binding is called; an absent binding is never an error (a search in mode
    `semantic` or `hybrid` answers 409 `search_unavailable`; without a queue the push stays off and keeps
    nothing). Enforced: `src/backup/feeds.ts`, `src/directory/feeds.ts`,
    `src/shard/feed-rpcs.ts`; tested by test/backup/search.test.ts ("does nothing, and keeps nothing, until
    a prefix is indexed"), test/backup/push.test.ts ("sends nothing, and keeps nothing, without a queue or
    a prefix") and test/directory/feeds.test.ts ("call no shard until a feed is set").
- sinks: the shards' own tables (the index, the push cursor and markers), Workers AI, the Vectorize index,
  the queue

### S16 Tenant placement

- paths: `src/routes/admin.ts`, `src/directory/placements.ts`, `src/directory/store.ts`, `src/cluster/shard-map.ts`, `src/cluster/router.ts`, `src/slots/ownership.ts`, `src/shard/placement-carve.ts`, `src/shard/placement-rpcs.ts`, `src/shard/slot-data.ts`, `src/shard/feed-rpcs.ts`
- where: `src/routes/admin.ts` (`/admin/placements`), `src/directory/placements.ts`, `src/directory/store.ts`
  (`placement_moves`, the map's `placements`), `src/cluster/shard-map.ts` (`ownerOfKey`,
  `validatePlacementPrefix`), `src/cluster/router.ts` (`callOwner`, `groupByOwner`, `callEveryShard`),
  `src/slots/ownership.ts` (`requireOwned`, the `slot_prefixes` restrictions), `src/shard/placement-carve.ts`,
  `src/shard/placement-rpcs.ts`, `src/shard/slot-data.ts` (range-filtered pages, guard triggers),
  `src/shard/feed-rpcs.ts` (`searchText`'s skip of released carves)
- reached by: P5 (the settings and migrations); every data route, through the map (routing only)
- input: an operator's prefix, shard count, placement id; the map a Worker routes with, possibly stale
- threats considered:
  - A placed key served or written by two shards, or a write acknowledged by a shard that then gives the
    key up without it reaching the placement's shard (I60).
  - A Worker with a map from before a placement, or before a slot's carve committed, writing a placed key
    on the shard that gave it up, or a search with such a map reaching other tenants' shards (I60, I61).
  - A release from before placements (a rollback) writing a placed key where nobody reads it (I62).
  - A data token creating, migrating or removing a placement (I2, I11).
  - The prefix in logs (G1): log lines name placements by id and moves by slot.
- invariants:
  - I60 A placed key has one holder: at every moment at most one shard accepts writes of it, only the
    shard the Directory's map names for it (the placement's shard once its slot's carve committed, the
    slot's owner before), and no acknowledged write is lost by a migration, its abort or a rebalance after
    it. A carve takes the slot move's move id and fences (I17), its change tracking and freeze, narrowed to
    the prefix; every data operation's ownership check reads the slot's restrictions in the same statement
    as its state and refuses a key the shard gave up (`stale_map`), one frozen (`slot_migrating`), one
    outside the prefix a placement's shard holds (`stale_map`); the Worker refuses keys of one slot on both
    sides of a placement's prefix used together (a commit, a read at one snapshot, a fenced write and its
    lease: `keys_not_colocated`), checked against every map it routes with, so the two parts' sequences are
    never merged. Placements may not nest and hold no `{` or `}`, so a
    scan or a change feed (one hash tag) is wholly in or out of a placement. A rebalance carries a slot's
    restrictions to its new owner, and is refused while a migration runs; promotions and cluster restores
    are refused while a placement holds keys. Enforced: `src/slots/ownership.ts` `requireOwned`,
    `src/shard/placement-carve.ts`, `src/shard/placement-rpcs.ts`, `src/directory/placements.ts`;
    modelled in `specs/placement.spock`; tested by test/directory/placements.test.ts (a migration under
    concurrent writes checked by the linearizability checker, abort, stale maps, a rebalance after).
  - I61 A text search whose prefix lies under a placement asks only that placement's shards, so other
    tenants' shards neither run its query nor time it (semantic and hybrid search query the deployment's
    one Vectorize index, then ask the holders of the hits, placed or not, to check them; a hit a stale map
    sent to a shard that gave its key up is refused there with `stale_map` and checked by its holder); a shard answers which slots and restrictions it served, and
    a read whose map is older than a carve (a shard answering that it released keys the map does not
    place) reloads the map and asks again. A shard asked only for prefixes it released runs no `MATCH`.
    Enforced: `src/cluster/router.ts` `callEveryShard`, `src/shard/feed-rpcs.ts` `searchText`; tested by
    test/routes/placement-search.test.ts (which shards are asked and which run a `MATCH`, with a fresh and
    a stale map).
  - I62 Storage refuses what code from before placements would write wrongly: once a shard's carve is
    frozen, guard triggers refuse a new or changed version, lease or queue item under the carved prefix,
    and on a placement's shard any outside its prefix, whatever code runs. A release from before
    placements would still read a placed key as missing on the shard that gave it up, and knows nothing
    of a carve under way (a frozen one refuses its writes, a tracking one records changes it never sends),
    so from the first migration on, rollbacks go only to releases with placements, unless every migration
    was aborted and no placement move remains, with no slot placed (docs/runbook.md, "Tenant placement";
    the rollback check's workload plays that case).
    The triggers are dropped again in the transaction that removes a shard's last restriction (every
    carve aborted, the restricted slots gone), when their conditions can refuse nothing, so a shard that
    ends with no placement stops paying their probe on its writes; the next restriction that needs them
    makes them again first. Enforced: `src/shard/slot-data.ts` `ensureCarveGuards`,
    `dropCarveGuardsWhenUnused`; modelled in `specs/placement.spock` (`no_guards`); tested by
    test/directory/placements.test.ts and test/shard/abort-move.test.ts ("a carve's guard triggers").
  - Off by default, and free when off: with no placement the map has no `placements`, routing is as
    before, and every data operation runs the statements it ran before (the restrictions are read by the
    ownership check's own statement), checked by test/routes/cost-budgets.test.ts.
- sinks: the Directory's `shard_map` and `placement_moves`, the shards' `slot_prefixes`, the KV map hint

### S17 Branches

- paths: `src/routes/branches.ts`, `src/routes/data.ts`, `src/kv/branches.ts`, `src/shard/branch-rpcs.ts`, `src/shard/slot-data.ts`, `src/shard/promotion-rpcs.ts`, `src/shard/shard.ts`, `src/worker/dry-run.ts`, `src/routes/mcp.ts`
- where: `src/routes/branches.ts` (`/branches`, and the key-value requests under `/branches/<id>/`),
  `src/routes/data.ts` (`routeData`: the header of an earlier design refused first), `src/kv/branches.ts`
  (`kv_branches`, `kv_branch_keys`), `src/shard/branch-rpcs.ts`, `src/shard/slot-data.ts` (the frozen pass's
  branch pages, `importSlotPage`, `purgeSlot`, `purgeRange`), `src/shard/promotion-rpcs.ts`
  (`purgeAfterPromotion`), `src/shard/shard.ts` (the alarm's sweep), `src/worker/dry-run.ts`,
  `src/routes/mcp-tools.ts` (`branch_*`, the `branch` argument; `src/routes/mcp-tool-kit.ts` `onBranch`)
- reached by: P2, P3 (an application or an AI agent trying writes out before proposing them); P5 decides the
  change set a branch becomes
- input: a prefix and `ttlSeconds`; a branch id (`br_` and 24 hex digits); every key, value, condition and
  idempotency key of a key-value request on a branch
- threats considered:
  - A branch write reaching the base without review: through the key-value store, a slot copy, a restore,
    the change log, the read cache, or a proposal that overwrites a base write made after the branch first
    wrote the key, or one the agent never saw (I66).
  - Reading or changing another client's branch by guessing or learning its id, or a token reaching a key
    of a branch outside its own scope (I65).
  - A proposal staging something other than what the branch held when it was proposed: a write racing the
    proposal; a change set staged and then lost track of (a discard, an expiry or a drop while it was
    being made) (I67).
  - Branches as a way around the guard rails: a read-only, suspended or over-budget client writing one, a
    write in maintenance, a dry run on one (I68).
  - Storage growth and orphans: branches never proposed or discarded, left on a shard that gave the slot
    up, or one client filling a shard for the others (I68).
  - A rollback to a release from before branches, or a client still sending the header of an earlier
    design: a request on a branch must never be served as one on the base. A branch is read and written
    only under `/branches/<id>/`, which no such release serves (it answers 404, and the client library
    throws that as an error, never an absent key), and the header `X-Stratadb-Branch` is refused (400) on
    every route (I69; docs/runbook.md, "Rolling back past branches").
  - Keys and values in logs (G1): log lines name a branch by nothing but its count in a sweep or a
    promotion's purge.
- invariants:
  - I65 A branch is its client's. The prefix of a new branch, and of every request on one (`?prefix=`), is
    validated and checked against the token's scope, and a key-value request on one checks its keys, before
    any shard is called (I5, I7); the shard holding it answers only the client that made it (and that
    client's minted tokens and OAuth grants, which act as the client, each still within its own scope); for
    any other client, an expired branch or a prefix that is not the branch's, it answers
    `branch_not_found`, as for a branch that does not exist. A client deleted and made again under the same
    name is another client (I87): a branch, an `Idempotency-Key` record and the branch cap are bound to
    the client record's id as well as its name (shard migration 43; a row from before it is bound by the
    creation time migration 42 added, as is one the release before writes, and one from before that carries
    neither and keeps the name alone). A proposal checks the keys it stages against the proposing token's
    scope again. Enforced: `src/routes/branches.ts`, `src/kv/branches.ts`
    `requireBranch`; checked by semguard `scoped-data-routes` and `data-routes-call-allowed-rpcs`; tested by
    test/routes/branches.test.ts ("stays in the token's scope and with its client", "is not the branch of
    a client deleted and made again under its name").
  - I66 What a branch writes reaches the base only through a change set an operator approves (I50, I51). A
    branch write changes only `kv_branches` and `kv_branch_keys` rows, which only `src/kv/branches.ts` writes,
    and which writes no other table (checked by semguard `branch-tables-confined`, which also sees quoted and
    `main.`-qualified names; a table name built at run time or behind a comment is beyond it, noted in the
    rule); the branch tables have no change-log triggers, so nothing reaches the change feed, an export, the
    search index or the push, and reads on a branch are never cached, with ETags of their own form
    (`"b<n>"`), which the base refuses. The first branch write of a key records the base version it was made
    over, and writing the key again keeps it: only a write whose `If-Match` names the base's version now
    moves it (a rebase). A key the base did not have is recorded by the slot sequence it was read absent
    at, and held from then on (`kv_absent_holds`, so garbage collection keeps every version written since;
    a slot move or a placement's carve hands the hold on, and an open branch's reading is held again from a
    sequence a standing hold covers, never from one below the floor that nothing proves): a key created and deleted again on the base since is absent
    again, but not the base the branch saw, and is refused like a new version (`baseWritten`), until the
    agent deletes it on the branch and writes it again under `If-None-Match: *`, which rebases it onto
    absent (checked by semguard `branch-keys-record-base-seq`: every row inserted names `base_seq`). A
    proposal requires every key to be still at that version (refused with
    `transaction_conflict` and `changed` otherwise), and the change set's approval checks the same versions
    again, so a base write made after the branch first wrote a key, and not rebased on, is never
    overwritten. The base is read live, never as a snapshot: no branch outlives the five minutes of version
    history but through the holds above. Enforced: `src/kv/branches.ts` `writeBranch`, `src/routes/branches.ts` `plan`; modelled in
    `specs/branches.spock` (`leak`, `stale_merge`, `reset_on_rewrite`, `absent_by_value`); tested by
    test/routes/branches.test.ts (a base write before the proposal, between two branch writes, and before
    the approval; a base key created and deleted again before the proposal, its hold, and both across a
    slot move; ETags; the linearizability checker over base and branch writes racing) and by the
    simulation (test/sim/run.ts `branchFlow`: no read of the base returns a branch's value before its change
    set is approved).
  - I67 A proposal stages exactly what the branch held, and its change set is never lost track of: the
    branch is closed to writes (`proposing`, under the proposal's idempotency key) in the same synchronous
    step of the shard that reads its keys, before anything is staged; a write meanwhile is refused with
    `branch_closed`. A refusal before the coordinator is called opens it again; once the coordinator was
    called, a definite refusal of the proposal itself (anything but `unavailable` or
    `idempotency_conflict`) opens it again too. Otherwise it stays `proposing` whatever the answer and
    outlives its expiry by an hour, and the same key again finishes the proposal or replays the change set. It takes a discard only once the key's
    coordinator has reserved the key (`reserveBranchDiscard`): in one step, it answers that nothing of the
    client's proposed from this branch (`proposed_from`; a change set stored by older code counts) is staged under the key and holds the key for an hour, so that a proposal still in flight is
    refused (`idempotency_conflict`) instead of staging after the discard answered. A proposal the
    coordinator refused for good is therefore not stuck; anything staged, or no answer, and the discard is
    refused (`branch_closed`; an older shard or coordinator refuses too). A branch dropped meanwhile (a
    promotion, a restore) does not lose the staged change set: the proposal answers it.
    Enforced: `src/kv/branches.ts` `freezeBranch`, `discardBranch`, `sweepBranches`,
    `src/routes/branches.ts` `proposeBranch`, `discardUnstaged`, `src/shard/branch-rpcs.ts`,
    `src/coordinator/changesets.ts` `reserveDiscard`, `propose`; modelled in `specs/branches.spock`
    (`unfrozen`, `orphan`, `unreserved`); tested by test/routes/branches.test.ts ("closes a branch to
    writes while it is proposed", "a branch being proposed", among them "is discarded when its coordinator
    refused it and staged nothing" and "refuses a proposal still in flight once a discard has answered")
    and test/coordinator/changesets.test.ts ("a branch discard's reservation").
  - I68 Branches stay inside the guard rails and their bounds. Every request on a branch but its reads is a
    write: it passes the client's gate (suspension, the kill switch, budgets), is refused for a read-only
    client and in maintenance, and has no dry run; making, writing and proposing one goes through the
    shard's `writeAs`, so a suspension is enforced on the shard (I63) even while a Worker's gate cache
    still says free, and on the target of a slot move, which the suspensions reach before the branches
    do. A branch holds at most 16 keys of text up to 64 KiB, a
    client 8 branches open or being proposed per shard and 64 with proposed ones, which hold no values
    (`branch_full`), for 60 seconds to 7 days; there is no shared limit per shard that one client could fill
    for the others: the clients an operator creates bound the total. The shard's alarm deletes expired
    ones. A slot move or a placement's carve carries a slot's branches to the target in its frozen pass
    (whole, while the freeze refuses requests on them) and the source's purge deletes them. Two moves do
    not carry them, and the source's purge drops them: one to a target still on a release from before
    branches (mid-deploy: it ignores the pages' branches), and a move in the legacy `copying` pass of a
    Directory from before live copies (src/directory/moves.ts `copyPage`), which reads no frozen pass;
    the agent gets 404 `branch_not_found` and starts again; a promotion's
    purge drops them (counting the live ones in the promotion's answer, `branchesDropped`, and logging them), and a restore starts without any.
    Enforced: `src/kv/branches.ts`, `src/shard/slot-data.ts`, `src/shard/promotion-rpcs.ts`,
    `src/shard/shard.ts`; tested by test/routes/branches.test.ts (caps, expiry, a slot move, a carve, a
    purge's count, a shard rebuilt from R2, a suspended client refused on the shard),
    test/shard/promotion.test.ts ("answers how many live branches the source's purge dropped") and
    test/directory/placements.test.ts (a carve, a rebalance, a suspended client's carried branches).
  - I69 Off by default, free when off, and closed to releases without it: a request off a branch runs as
    before, with no statement or call more (the shard's alarm spends one index step on branches, and is
    armed for them only once one exists); checked by test/routes/cost-budgets.test.ts and
    test/routes/branches.test.ts ("costs a shard without a branch due one statement of its alarm"). A
    request on a branch has paths no earlier release serves, and the header of an earlier design is
    refused on every route; tested by test/routes/branches.test.ts ("refuses the branch header on every
    route, writing nothing") and test/e2e/client.test.ts (a 404 of a server without branches is an error).
- sinks: the shards' `kv_branches` and `kv_branch_keys`; the coordinators' change sets

### S18 Server version, features and error guidance

- paths: `src/core/version.ts`, `src/index.ts`, `src/routes/whoami.ts`, `src/routes/mcp.ts`, `src/worker/http.ts`, `client/src/index.ts`
- where: `src/core/version.ts`, `src/index.ts` (`health`), `src/routes/whoami.ts`, `src/routes/mcp.ts`
  (`serverInfo`), `src/worker/http.ts` (`ERROR_GUIDANCE`), `client/src/index.ts` (`server()`, `unsupported`)
- reached by: P1 (`/health`), every data credential (`/whoami`, the MCP tool `whoami`), P4 (the client)
- input: none from the request: both answers are constants of the code
- threats considered:
  - An anonymous caller fingerprinting a deployment from what `/health` tells it, to aim at what an older
    release or an opt-in feature lacks (I70).
  - Guidance that misleads an agent into a harmful retry: a write retried under a new key after an
    unknown outcome, a refusal retried forever, a suspension worked around (I71).
  - A client that decides from a cached feature list sending a request elsewhere or with other
    credentials (I71: it only ever asks `whoami` of the same origin, with the same token).
- invariants:
  - I70 `/health`, which takes no credentials, answers only `status`, `version` (the Worker version id,
    already public there), `serverVersion` (a constant) and `jurisdiction`, and reads no stored record.
    `features` is answered only to an authenticated caller (`GET /whoami`, the MCP tool `whoami`).
    Accepted: `serverVersion` tells an anonymous caller which release runs, as `version` already did by
    its deploy id; the code is public, so the release names nothing an attacker could not try; the
    features add nothing the version does not imply (they depend on the code only, never on the
    configuration, so they reveal no operator setting: not which prefixes are indexed, nor whether OAuth or
    placements are in use). Enforced: `src/index.ts` `health`; tested by test/worker/worker.test.ts (the
    exact fields of `/health`) and test/routes/whoami.test.ts.
  - I71 Every error code's guidance is fixed per code (it never repeats the request) and leads an agent
    that reads only `retryable`, `hint`, `Retry-After` and the routes a hint names to the recovery the code
    needs: never a retry under a new key where the outcome may be unknown, never a retry of a refusal that
    needs a person (`client_suspended`, `approval_refused`, `misconfigured`). Every hint is at most 140
    characters, names only routes, headers and fields that exist, and docs/agents.md names every code.
    The client's own `unsupported` is built from a feature name (a constant) and sends nothing; the
    `whoami` behind `server()` goes to the client's own origin with its own token; the probe after a 404
    or 405 is sent once, never retried, and not again for a minute after it fails. Enforced: `src/worker/http.ts` `ERROR_GUIDANCE`, `client/src/index.ts` `send`; checked by
    test/e2e/agent-eval.test.ts (scripted MCP sessions over every code: a live scenario, recovered for
    real, where a test can bring the error about; otherwise the Worker's own answer injected once into a
    live session, which tests the decision and that the request it leads to is accepted, not that the
    condition would end; a hint for a code whose outcome may be unknown must keep the same
    Idempotency-Key, a retryable one must name a wait, and a retry must resend the same call) and
    test/core/errors.test.ts, and the client's by test/compat/client-compat.test.ts, which CI also runs
    against the oldest supported server (`npm run compat`).
- Free: `/health` and `/whoami` read constants; the client asks nothing before a feature's route answers
  404 or 405, then one `whoami` for its life.
- sinks: the `/health` and `/whoami` answers; the client's requests to its own origin

### S19 Sagas

- paths: `src/routes/sagas.ts`, `src/routes/admin.ts`, `src/coordinator/sagas.ts`, `src/coordinator/coordinator.ts`, `src/core/credentials.ts`, `src/routes/mcp.ts`
- where: `src/routes/sagas.ts` (`/sagas`, `/sagas/<id>`, `/sagas/<id>/cancel`), `src/routes/admin.ts`
  (`/admin/sagas`), `src/coordinator/sagas.ts` (the engine), `src/coordinator/saga-store.ts` (`sagas`,
  `saga_steps`), `src/coordinator/saga-sends.ts`, `src/coordinator/saga-types.ts`,
  `src/coordinator/coordinator.ts` (the saga RPCs, the alarm), `src/core/credentials.ts`,
  `src/routes/mcp-tools.ts` (`saga_*`)
- reached by: P2, P3 (an application or an AI agent handing over a plan); P5 cancels, retries and
  abandons them
- input: up to 16 steps (each a commit's writes and conditions, or a transfer, and its compensation),
  `ttlSeconds` and an `Idempotency-Key`; a saga id (`sg_<pool>_<24 hex>`); an operator's note
- threats considered:
  - A saga as a way around the token's scope: a step, or a compensation, on a key or account outside it;
    a later step run after the token was narrowed or revoked; another client's saga read or cancelled
    (I72).
  - A step applied twice (a resend after a lost answer, a retry after an eviction), or compensated while
    its outcome is unknown, so that a step that did land is never undone (I73).
  - A saga left half done without anyone seeing it: compensations skipped after an eviction, a
    compensation that keeps failing, a client deleted mid-way (I74).
  - A saga as a way around the guard rails: a suspended client's steps going on from the alarm, writes
    in maintenance mode, a review prefix written without review, a budget or an approval skipped, an
    over-large plan or too many open sagas filling a coordinator (I75).
  - A revoked credential. Two answers were possible, pausing (as for a suspension) or compensating; a
    saga **compensates**: a revocation is meant to end what the token started, and a paused saga would
    hold its applied steps (and reserved budget) until its deadline. Its compensations are allowed,
    with the client's standing only: they undo what the credential was allowed to do, inside the scope
    checked at submission, and refusing them would leave the half-done state the revocation's owner
    least wants. A suspension **pauses** instead, compensations included: the kill switch stops every
    write of the client, and an operator who resumes it, or deletes it, decides what happens next (I75).
    The check covers every credential, `API_TOKEN`'s OAuth grants included, and fails closed: when the
    records cannot be read, the step waits and is tried again rather than start on a credential that may
    have been revoked.
  - A step in doubt for longer than its idempotency record lives (a day): a saga paused by a suspension
    or maintenance mode, or retried by an operator days later, would send a key-value step again after
    the shard forgot it, and apply it a second time over a newer write, or, conditioned, have it refused
    and taken as failed, so that a step that did land is never undone (I73, I74).
  - A minted token that expires before its saga ends: the saga would be cancelled by a clock the agent
    chose. Refused at submission (I75).
  - A Workers OIDC subject binding removed while a saga started with its token runs: accepted. The
    binding lives in one CONFIG record (`oidc`), which `credentialLapse` does not read: checking it would
    add a KV read per forward step for a prototype credential, and the token is short-lived. Removing the
    binding stops new requests; a saga started before goes on as its client, inside the scope checked at
    submission; an operator cancels it (`POST /admin/sagas/<id>/cancel`) or suspends or deletes the
    client, which the saga does see (I75).
  - A restore or a promotion rewinding a shard under a saga: a step recorded applied whose write is gone
    (its `restore` is refused, I73, and the saga is stuck for an operator), or a transfer step resent (its
    id is kept with the ledger, I10).
  - Keys, values and accounts in logs (G1): saga log lines carry `sagaRef` (`logRef`), a step index and an
    error code only.
- invariants:
  - I72 A saga is its client's, and stays inside its token's scope. At submission every key a step or a
    compensation reads or writes is checked against the token's scope and its write permission, every
    account a step or compensation debits against its ledger level and accounts, and every transfer id,
    before any coordinator, shard, budget or cache call (I5, I7); a step on a branch is refused. Every
    step and compensation is then written as the client (`by`), through its gate and the shards'
    `writeAs` (I63). `GET /sagas/<id>` and its cancel answer only the calling client's own sagas whose
    keys and debited accounts, its steps' and its compensations' (every one the view names), the token
    may reach, and with transfers only to a token with ledger read; any other is 404 `not_found`, as
    across clients, so a narrower minted token learns nothing of it; the list keeps only those. A cancel,
    which writes the compensations, also needs ledger write when they move money; the coordinator
    refuses another client's id itself. Enforced: `src/routes/sagas.ts` `postSaga`, `requireSagaView`,
    `ownSaga`, `requireSagaCancel`, `src/coordinator/saga-store.ts` `view`, `src/coordinator/sagas.ts` `cancel`; checked by semguard
    `scoped-data-routes` (a saga's coordinator, `sagaCoordinatorFor` or `coordinatorOfSaga`, reached
    only after a scope check; the reads by id and the list, whose scope is the saga's own and known only
    once read, carry a reviewed exception and are checked before anything is answered),
    `data-routes-call-allowed-rpcs` (only `startSaga`, `listSagas`, `sagaStatus` and `cancelSaga`, never an
    operator's), `idempotency-keys-client-scoped` and `data-routes-reach-objects-via-router`; tested by
    test/routes/sagas.test.ts ("refuses keys and accounts outside the token's scope", "shows a client
    only its own sagas", "shows a saga only to a token whose scope covers its steps and compensations,
    and answers 404 otherwise", "does not show a transfer back from an account outside the token's
    accounts").
  - I73 Each step is applied at most once, and compensated only once its outcome is known. A step's exact
    request is stored, and the step marked `running`, before it is sent, under its own idempotency key
    (`@@saga:<id>:<step>.<attempt>`; a compensation's `@@saga:<id>:<step>:undo.<n>`; no client may send a key
    starting with `@`, semguard `idempotency-keys-client-scoped`) or its transfer id; a step in doubt is
    resolved by sending the same request again, and nothing is compensated, nor a later step run, while
    one is. Each step is one commit or one transfer, so I8 and I10 hold for it unchanged. A `restore`
    compensation writes back the values read before the step, conditioned on every key still being at
    the version the step wrote, and the step itself on the versions read, so neither ever overwrites a
    write made by anyone else in between. A key-value request is sent again only within
    `SAGA_RESEND_LIMIT_MS` of its first send (`sentAt`, stored just before the request first leaves for a
    shard, so a request held by maintenance mode or the client's gate is no resend): an hour short of the shards'
    idempotency records' day (`CLIENT_KEY_RETENTION_MS`, on which it is based, so a rollback to code
    that purges at a day stays safe); past it, or when a resend is refused on a version (which may be
    about an earlier send that landed), the saga is stuck with `stuckReason: "in_doubt"`, never taken as
    failed nor re-planned; an operator's retry then plans it again under a new key, which the runbook
    says to do only once the operator found it not applied. A transfer has no such limit: a ledger keeps
    its transfer ids. Only idempotent RPCs are retried (semguard `idempotent-retries`, which lists the
    saga RPCs). Enforced: `src/coordinator/sagas.ts` `forward`, `plan`, `compensationOf`,
    `tooLateToResend`, `doubtOnResend`, `src/coordinator/saga-sends.ts` `issue`; a resend across slots the coordinator answers
    `transaction_not_prepared` (decided, but its parts' records gone) is in doubt too, never failed
    (`sendKv`); modelled in `specs/saga.spock` (`rerun_without_idempotency`,
    `compensated_before_outcome_known`, `resend_after_expiry`); tested by test/coordinator/sagas.test.ts
    (answers lost through `test/support/chaos.ts`, an eviction, a cancel while a step is in doubt, random
    faults, a step in doubt past the limit, a resend refused on a version) and test/routes/sagas.test.ts.
  - I74 Every saga ends where it is seen: `completed`, `compensated`, or `stuck`, stored and listed by
    `GET /admin/sagas?status=stuck`, never a silent half. Its phase is stored with its steps, so an
    eviction resumes compensating where it stopped; every open saga is due on the coordinator's alarm,
    which an instance fresh after an eviction finds on its first re-arming and an agent's look at an
    open saga re-arms; a run driving a saga holds it for `SAGA_LEASE_MS`, so the alarm does not fire in
    a loop meanwhile; a step or compensation failing `MAX_SAGA_ATTEMPTS` (8) times in a row leaves it
    stuck (`failing`), a step in doubt too long leaves it stuck (`in_doubt`), its step and error shown,
    the stuck ones listed first; an operator's retry sends the same stored request (or, in doubt, plans
    it again), and an abandon writes nothing. A saga past its deadline, or whose credential lapsed, is cancelled and compensates. Enforced:
    `src/coordinator/sagas.ts` `drive`, `advance`, `resolve`, `src/coordinator/saga-store.ts` `retryLater`, `stick`; modelled in
    `specs/saga.spock` (`fixed`, `ends` under fair alarms; `compensation_skipped_on_crash`); tested by
    test/routes/sagas.test.ts ("is stuck when a compensation keeps failing, and an operator abandons it")
    and test/coordinator/saga-alarm.test.ts.
  - I75 Sagas stay inside the guard rails and their bounds. The request is a write (refused for a
    read-only client and in maintenance, budgeted, gated); each further key-value step counts a write and
    each transfer and compensating transfer reserves its amount at submission, the unused given back once (a compensation still `compensating`, whose
    outcome is not known, stays counted).
    A key under a `requireChangesets` prefix is refused (`changeset_required`), for steps and
    compensations alike: a saga has no reviewer, so it is no way around one. An operator's retry or
    cancel is refused in maintenance mode too, an abandon is not (semguard
    `admin-decisions-refuse-read-only`). A transfer the client's
    policy holds waits for its approval (polled by a read, no ticket). Before every send the alarm checks
    maintenance mode and the client's gate: either makes the saga wait, without counting an attempt.
    Before every forward step the credential that started it must still stand (the client record of its
    id, I87, the minted token unrevoked and unexpired, the OAuth grant, for `API_TOKEN` a value still set:
    a 64-bit fingerprint of the one presented is kept, `secretFingerprint`), or the saga compensates. While
    `oauthEnabled` is off a saga started through a grant that still stands takes no step, and compensates at
    its deadline at the latest; one whose grant or client is gone compensates at once (`credentialStanding`,
    `src/coordinator/gate.ts`, a lapse looked for first, which a change set's apply uses too, I51). A
    saga started with a minted token may not run past the token's expiry (400 at submission). A Workers
    OIDC binding is not checked (accepted above).
    Bounds: 16 steps, a body of 256 KiB, 16 sagas not yet ended per client (`rate_limited`), an ended
    saga deleted a day later. Enforced: `src/routes/sagas.ts` `reserveSagaBudget`, `requireSagaData`,
    `src/coordinator/sagas.ts` `lapse`, `submit`, `src/coordinator/saga-sends.ts` `issue`, `src/core/credentials.ts` `credentialLapse`;
    tested by test/routes/sagas.test.ts ("guard rails mid-saga": a suspension pauses, maintenance mode
    waits, a revoked minted token compensates; "refuses review prefixes, branches and malformed plans").
  - I76 Free when unused, and closed to releases without it: no other route reads or writes a saga; the
    tables are created by a pool object's first saga only, never by a migration, the alarm or a listing;
    the coordinator's re-arming asks whether they exist in the statement it runs anyway, and reads the
    sagas' due times only where they do (checked by test/routes/cost-budgets.test.ts, unchanged, and
    test/coordinator/saga-alarm.test.ts, a cross-shard transfer, its alarm and the operators' listings
    leaving every pool object without the tables); the tables are new, so an earlier release runs beside
    them untouched, answers 404 on `/sagas`, and leaves the sagas where they stopped until the release
    with them is back; the client sends no saga call to a server whose `features` lack `sagas`. Checked by
    the rollback check (test/rollback/workload.ts) and test/compat/client-compat.test.ts.
- sinks: the coordinators' `sagas` and `saga_steps` (plans, values a `restore` keeps, until a day after the
  end); the shards' writes and transfers as the client; the client's activity log and budgets

### S20 Operator console

- paths: `src/routes/console.ts`, `src/routes/console-page.ts`, `operator-console/`, `scripts/build-console.mjs`, `src/index.ts`, `src/routes/admin.ts`, `src/worker/budget.ts`
- where: `src/routes/console.ts`, `src/routes/console-page.ts` (generated), `operator-console/` (`page.html`,
  `console.css`, `console.js`), `scripts/build-console.mjs`, `src/index.ts` `route`, `src/routes/admin.ts`
  (`GET /admin/clients/<name>`), `src/worker/budget.ts` `budgetView`
- reached by: P1 (the static page, while `ADMIN_CONSOLE` is "on"); P5 (every request the page makes, with
  `ADMIN_TOKEN`); P4 indirectly: keys, change-set values, client and token labels, suspension reasons,
  account ids and prefixes it shows were chosen by clients and their users
- input: none for the page; for the page's script, every answer of the `/admin` routes it reads
- threats considered:
  - Stored XSS: a value an agent or end user chose (a key, a staged value, a token label, a suspension
    reason relayed from an operator note) runs as script in the operator's browser and uses or exfiltrates
    the admin token (I81, I82).
  - The admin token kept beyond the page: in storage, a cookie, the URL, the history or a referrer, where
    another page, an extension, a shared machine or a log could read it later (I81).
  - The page framed (clickjacking an approval), loading code or styles from elsewhere, or posting the
    token to another origin (I82).
  - An anonymous caller using the page to probe or reach anything: it is served before authentication
    (I80), and its requests are the API's (I83).
  - The console widening `/admin`: a convenience route that answers more, or to a data token (I83).
  - An admin-token holder (or a stolen admin token) turning on an HTML surface the operator did not want
    (I80: only a deploy can).
- invariants:
  - I80 `GET` and `HEAD /admin/console` are answered before authentication only while the deployment's
    `ADMIN_CONSOLE` variable is exactly "on" (set in `cloudflare.config.ts`, so only a deploy changes it;
    no request or runtime configuration can), only on that exact path, and only after the per-address rate
    limit (as a failed authentication counts: I1). The page is a constant: its handler reads no request
    field, makes no lookup and reaches no Durable Object, KV namespace, bucket or other route module.
    Off, or for any other method or path, the request is routed as before: 401 without a token, 404 with
    the admin token, as a release without the console answers. Accepted: while it is on, an anonymous
    caller learns that it is on, and reads the page's code, which is public in this repository anyway.
    Enforced: `src/index.ts` `route`, `src/routes/console.ts` `isConsolePath`, `handleConsole`; checked
    by semguard `authenticated-routes` (the console branch, after `enforceRateLimit`, and the module's
    reach), and by test/routes/console.test.ts (off and on, every method and near path, the rate limit,
    no object, KV or R2 call).
  - I81 The admin token lives only in the console script's memory: the input field (a masked text field in
    no form, so that no password manager offers to save it) is cleared when it is read; it is never written
    to local or session storage, IndexedDB, the Cache API, a cookie, the URL or the history, never posted
    to another window, the location or `navigation`, the window name, the title, the clipboard or
    `navigator.credentials`; it is sent only in the `Authorization` header of requests to this origin's
    `/admin/...` paths (never /admin/console, /health or a redirect); a 401, Forget token and a reload drop
    it. Every API value reaches the DOM as text (`textContent`, Text nodes), never through an HTML sink,
    and no attribute is set from data. Enforced: `operator-console/console.js`; checked by semguard
    `console-token-in-memory` and by test/browser/console.mjs (CI job `console`): HTML, script and
    event-handler payloads in client names, keys, change-set values, token labels, reasons, account ids and
    prefixes render as inert text, no script runs, no element is made of them, no CSP or Trusted Types
    violation; storage, cookies, the URL and the DOM hold no token after connecting; a reload forgets it.
  - I82 The page is served with `Content-Security-Policy: default-src 'none'; script-src '<sha256 of its
one inline script>'; style-src '<sha256 of its one inline style>'; connect-src 'self';
frame-ancestors 'none'; base-uri 'none'; form-action 'none'; require-trusted-types-for 'script';
trusted-types 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
    `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `Cross-Origin-Opener-Policy: same-origin`,
    and no CORS header (G2). It loads nothing from anywhere (no external script, font, image or
    stylesheet: G3 holds for the Worker, and the page names no URL), has no inline event handler, and is
    the build of its sources: `npm run check` fails when `src/routes/console-page.ts` is out of date
    (`scripts/build-console.mjs --check`, which also refuses an inline handler, an external URL or a
    second script or style). Enforced: `src/routes/console.ts` `CONSOLE_HEADERS`; checked by
    test/routes/console.test.ts (the exact headers; each hash recomputed from the served page) and by
    test/browser/console.mjs.
  - I83 The console widens no surface: every request it makes is to a route of `src/routes/admin.ts` or
    `backup.ts` (or `/health`, without the token), each authenticated, rate limited and audit-logged as
    curl's would be; each action that changes something is shown first as its exact method, path and body,
    and sent only when the operator confirms it. Read-only mode is changed by `PATCH /admin/config`, which
    reads KV directly, not the isolate's cached copy or the defaults, and fails closed (503 `unavailable`
    or `misconfigured`, nothing written) when it cannot be read or is invalid; the settings not named are
    written back as KV shows them at that location, possibly up to about 60 s old, so after a change made
    elsewhere the operator waits about a minute or re-reads with GET before patching. Rare or destructive
    operations (creating or revoking clients, which would put a new token on the page; restores,
    promotions, cluster restores, putting keys back, OIDC, schemas, feeds, snapshots) are left out. The
    routes added for it, `GET /admin/clients/<name>` (read-only; minted tokens of the client as it is now
    only) and `PATCH /admin/config`, take the admin token only (I2, I11) and answer no token or hash.
    Enforced: `operator-console/console.js` (`ACTIONS`, `send`), `src/routes/admin.ts` `getClientRoute`,
    `patchConfig`, `src/core/config.ts` `storedConfig`; checked by semguard `admin-token-routes` and by
    test/browser/console.mjs (each action's request against docs/api.md; nothing sent before confirming or
    on Cancel) and test/routes/console.test.ts (the routes answer the admin token only, and no token; PATCH
    changes only the fields named and fails closed on an unreadable or invalid stored value).
- sinks: the operator's browser (the DOM of one page); the `/admin` routes, through the operator's token

## Global invariants

- G1 Request paths of data routes, which contain keys, are never logged or sent to metrics: metrics carry
  a fixed route name, and besides it only the method, status, cache status, the caller's own name
  (`x-stratadb-caller`, at most 32 of `a-z 0-9 -`), the data centre, the client's name (a label the operator
  chose when creating the client, which the `request` log line carries too), the kind of credential and the
  error code (`src/core/observability.ts`
  `recordRequest`; tested by test/core/observability.test.ts, "names the client, its kind of credential
  and the error code, never a key or token"). Nor does the platform log them: Workers Logs' invocation logs (on by default, one per
  request, with its URL and headers) and traces (which record URLs) are turned off in `cloudflare.config.ts`
  (`observability.logs.invocationLogs` and `observability.traces.enabled` false), as are real-time
  Issues, query strings are redacted from any URL still recorded, and no Logpush job or Tail Worker
  receives invocations (`logpush`, `tailConsumers`, `experimental.streamingTailConsumers`), checked by `test/repo/repo-config.test.ts`; a Worker
  deployed before that setting keeps writing them until it is deployed again, and lines already written
  stay for Workers Logs' retention period (docs/deploying.md). `cf observability tail` or `wrangler tail`, which an operator runs by
  hand, does print each request's URL to the operator's terminal (docs/runbook.md, "Logs").
  Enforced: `src/core/observability.ts` `routeNameOf` and `adminRouteNameOf`, `src/index.ts`; checked by semguard
  `no-logged-secrets` (no path, prefix, `after` or `cursor` (a listing's or the change feed's), nor a slot move's row key `pk`, is logged;
  the /admin audit line, which logs an operator's route with every name, id and key prefix as `*` (`adminRouteNameOf`), is its one marked exception) and
  `console-only-in-log` (every line goes through `src/core/log.ts`). Since a field named otherwise slips past a
  rule of names, every log line is flat: its fields are an object literal with no spread but
  `...errorFields(...)`, each a literal, a constant, a `logRef`, a number or boolean by its shape, or under a
  short list of names of the service's own identifiers (request id, shard, slot, state, version, move and
  promotion ids...), each of which vouches only for a flat value, one of a service record's own identifier
  members (a move's slot or fence, never a transaction record's transfer), the shard's own name, a domain
  error's code, or a string named as the
  field; a slot move is logged by those fields (`moveId`, `fromShard`, `toShard`), never with its copy
  cursor, and a client's scope by its ledger access and prefix counts, never its prefixes. A line's
  message is a literal or a template of flat values, `errorFields` takes only a caught error, and `log` is
  only ever called by its name (never aliased, imported renamed, `.call`-ed, `Reflect.apply`-ed or given
  spread arguments).
  Checked by semguard `log-fields-flat` (the few reports of counts spread whole carry marked exceptions).
  A platform failure whose message may name what it touched (the Cache API's quotes the entry's URL, a
  key; a rate limiter's its key, a client address) is logged by its name alone (`errorNameFields`). Account ids and transfer ids (the client's default transfer id is `<from>.<uuid>`, so it
  starts with an account's id) are logged by the Coordinator and the Shard only as `logRef` (`src/core/log.ts`: the first 16 hex
  digits of their SHA-256, which an operator can compute from an id; account ids are guessable, so this keeps
  them out of the logs' text, not secret from someone with a candidate id); checked by the same rule (no
  field named `transferId`, `accountId`, `lostLegs`... but through `logRef`). So is a key-value commit's
  `txnId` or idempotency key (the client's `Idempotency-Key`), as `txnRef`, single-slot or multi-slot
  (no field named `transactionId` or `idempotencyKey` but through `logRef`). A domain error's reason, the
  text a client sees, can name a key, an account or an id: errors are logged by `errorFields`
  (`src/core/log.ts`), which logs a `DomainError` by its code alone; checked by semguard
  `domain-errors-logged-by-code` (no log line reads a `.message`, `.reason` or `.stack`, calls `String` or
  `toString`, puts an error in a template, or names a local holding an error's message). A `SyntaxError`,
  whose message quotes what `JSON.parse` read (stored data), is logged by its name alone. The environment (every binding and token), a
  request (its `Authorization` header) and a request's context are never handled whole: checked by semguard
  `env-never-whole` (none is logged, serialized, cloned, enumerated with `Object.*`, `Reflect.ownKeys`,
  `for ... in` or `for ... of`, put in a response, copied with `Array.from`, or spread, nor a local set to
  one or a literal holding one; known by name or by its declared type, `Cloudflare.Env`, `Request`,
  `RequestContext` or `Headers`; nor handed to any function but a short list of the project's own that
  take one, a method of `this`, or a module's `WeakMap`).
- G2 No CORS headers are sent. Enforced: absence in `src/`; checked by semguard `no-cors-headers`.
- G3 The Worker and its Durable Objects make no outbound network requests (no `fetch`, socket or WebSocket):
  nothing a request names can make the service call a URL. Enforced: absence in `src/`; checked by semguard
  `no-outbound-requests` (also no `globalThis[...]`/`self[...]` by a computed name and no `Reflect.*` on
  them, which could reach `fetch` by a name built at run time). The export's pipeline binding (A7) is not
  an outbound request in this sense: like R2 or Analytics Engine, it is a binding the operator configures
  to a stream in their own account, its destination is fixed by `cloudflare.config.ts`, and nothing a request
  sends can name another; `send` is the only call made on it (`src/backup/export.ts`), from the shard's alarm
  (checked by semguard `export-sink-confined`; `specs/export-log.spock` models the alarm's order of
  shipping, sending and trimming the log). So are the feeds' bindings (A8): Workers AI (`AI`), the Vectorize
  index (`SEARCH_VECTORS`) and the queue (`CHANGES_QUEUE`), each named in `cloudflare.config.ts` by the
  operator, read only in `src/backup/feed-bindings.ts` (checked by semguard `feed-bindings-confined`, I58).
- G4 Domain failures cross Durable Object RPC as a `Result`, never thrown, so the Worker never takes one
  for an infrastructure failure to retry. Enforced: `src/core/errors.ts` (`capture`, `unwrap`), the Shard,
  Coordinator and Directory methods; checked by semguard `domain-errors-not-thrown-over-rpc` (a method
  answering a `Result` has no `throw` of its own but marked re-throws of infrastructure errors).
- G5 No code is built from strings at run time (`eval`, `Function`), in the Worker or the client. Enforced:
  absence in `src/` and `client/src/`; checked by semguard `no-dynamic-code`.
- G6 A request body is read only with a limit: its Content-Length is checked, its stream counted as it is
  read and cancelled past the limit, so a caller cannot make the Worker hold more than a route takes.
  Enforced: `src/worker/http.ts` (`readBodyBytes`, `readBodyText`, `readJsonObject`); checked by semguard
  `bounded-body-reads` (nothing else reads a request's body, and every read passes its limit).
- G7 Ids and tokens (client tokens, large values' object names, snapshot ids, generated idempotency keys)
  come from the platform's cryptographic random source, never `Math.random`. Enforced: `crypto.randomUUID`,
  `crypto.getRandomValues`; checked by semguard `crypto-randomness` (`Math.random` only for backoff
  jitter, in `src/core/retry.ts` and the client).
- G8 An error a client sees carries a code and a reason written for it, never a caught exception's text
  (table names, object names, stack frames). Enforced: `src/worker/http.ts` `errorResponse`, `src/core/errors.ts`;
  checked by semguard `errors-carry-no-internals`.
- G9 The Worker's request path holds no storage: the modules that authenticate, parse and route a request
  reach data only through a Durable Object's methods, so the Shard validates every write again. Enforced:
  `src/index.ts`, `src/worker/http.ts`, `src/worker/auth.ts`, `src/worker/scope.ts`, `src/routes/*.ts`; checked by semguard
  `worker-holds-no-storage`.
- G10 With `JURISDICTION` set, every Shard, Directory and Coordinator lives in that jurisdiction, and a
  deployment never serves from objects of a jurisdiction other than the one its data is in. Every id and
  stub is taken by `src/cluster/residency.ts` from the namespace restricted to the jurisdiction; an invalid
  setting refuses every request but /health (503 `misconfigured`, reported by /health) and takes no stub.
  The jurisdiction first used is recorded in CONFIG (`residency`, written only when absent and no shard
  map is published, or none is configured for a map published before the record existed; with none
  configured, a request whose first write of the record fails is served and the record written again
  later, since a missing record refuses a configured jurisdiction just as "none" does); while the
  configured one differs, every request but /health is refused (503 `misconfigured`) before any object
  is reached, and the hourly sweep does not run. An object of the earlier jurisdiction holds its alarm
  instead of calling the new jurisdiction's objects: for a minute at a time in its first 15 minutes
  outside (and while the setting is invalid), then for an hour. It knows its place from its own id:
  `ctx.id.jurisdiction` when the platform gives it, else whether its id equals `idFromName` of its own
  name in the namespace restricted to the configured jurisdiction; an object with neither its
  jurisdiction nor its name is not held (logged once; every object is reached by name). The read cache is off while a jurisdiction is set (N7). Accepted: KV is eventually consistent,
  so a location that does not yet see a new deployment's record but sees its published map refuses for
  up to about a minute; and workerd implements no jurisdictions, so the tests check the jurisdiction asked
  for with namespace doubles. Enforced: `src/cluster/residency.ts` (`shardStub`, `directoryStub`,
  `coordinatorStub`, `requireResidency`, `holdIfStranded`), `src/index.ts` `route` and `scheduled`,
  `src/routes/kv.ts` `readLatest`; checked by semguard `objects-in-jurisdiction` and, by type,
  `objects-in-jurisdiction-typed` (no namespace method is called outside `src/cluster/residency.ts`), and by
  test/cluster/residency.test.ts. The record is modelled in `specs/residency-record.spock`: data is created in
  one jurisdiction only as long as `JURISDICTION` is not changed before the record has reached every
  location (docs/deploying.md, "Data residency": chosen before the first deploy); a change within KV's
  propagation window, or while the first version still serves before any request, can create data in
  both (models `change_in_window`, `change_in_rollout`).
- G11 A Durable Object costs nothing while idle, and its schema is current before it serves. A shard's
  alarm is set only for work that is due: every write arms it (to ship the records the write logged), so
  the alarm writes only under a test of whether anything is due, and an idle shard's alarm stays unset
  once its log has shipped (an unguarded sweep once woke every shard each second, for ever). Each object
  migrates when it starts, never from inside a transaction a refused request rolls back with the
  migration in it. Enforced: `src/shard/shard.ts` `alarm`, the constructors of `ShardBase`, `Coordinator`
  and `DirectoryStore`, `src/budget/budget.ts` `migrate`; modelled in `specs/shard-alarm.spock`
  (`sweeps_always`). An alarm that is set is never moved later: a shard written to more often than its
  delay still runs its alarm (`src/shard/base.ts` `scheduleAlarm`, `src/directory/directory.ts` `alarm`;
  modelled in `specs/alarm-kept.spock`); checked by semguard `alarm-writes-when-due` and `migrations-at-start`, and by
  test/shard/shard.test.ts ("leaves no alarm set").
