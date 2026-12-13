# Threat model: stratadb

<!-- threat-model-format: 1 -->
<!-- Read by security reviews (the security-audit skill and reviewers). Keep it current: see "Keep it
current" in that skill, and change it like code. -->

## System

stratadb is a key-value store with multi-key transactions and a double-entry ledger, run as a Cloudflare
Worker (`src/index.ts`) over SQLite Durable Objects (shards), with KV (shard map, runtime config), R2
(backups, large values) and the Cache API (read cache). It is one deployment (`db.wonbyte.dev`), single
operator, used by server-side applications. The TypeScript client (`client/`) is published
on npm. Tests (`test/`), `scripts/` (operator and CI tools) and the docs site do not ship in the Worker.

## Principals

- P1 Anonymous internet caller: anyone who can reach the Worker. Controls: method, path, headers, body of
  any request. Trusted for: `GET /health` only.
- P2 Scoped client: an application holding a per-client token created with a `scope` (key prefixes and a
  ledger level none/read/write/system). Controls: everything P1 controls, with that token. Trusted for:
  keys under its prefixes and ledger actions up to its level.
- P3 Full data client: holder of `API_TOKEN` (or a client token without a scope). Controls: as P2. Trusted
  for: every data route (`/kv`, `/batch`, `/transactions`, `/ledger`), not `/admin`.
- P4 End user of an application: supplies keys, account ids and values that an application passes to the
  client library or the API. Controls: those strings only. Trusted for: nothing.
- P5 Operator: holder of `ADMIN_TOKEN`; runs `/admin` routes and `scripts/`. Trusted for: everything in
  the deployment, including restore, rebalance, config and client management.
- P6 Repository contributor: opens pull requests, possibly from a fork. Controls: code and the pipeline
  file of the PR. Trusted for: nothing until merged.
- P7 Cloudflare account, the GitHub repository's admins and its environment secrets: trusted (out of scope).

## Assets

- A1 Stored values and keys of every application.
- A2 Ledger balances and entries: money must be neither created, lost nor moved twice.
- A3 Tokens: `API_TOKEN`, `ADMIN_TOKEN`, per-client tokens (stored as SHA-256 hashes in KV).
- A4 Backups and restored copies in R2 (30 to 37 days of history, including deleted values).
- A5 The Cloudflare and npm deploy credentials used by CI.
- A6 Availability and integrity of the shard map during slot moves.

## Wanted

- W1 P1 reaches any route other than `/health`, or reads data or timing that reveals a token. Where: S1.
- W2 A P2 token reads, lists, writes or deletes a key outside its prefixes, or exceeds its ledger level,
  by any route (kv, list, batch, transactions, large values, read cache, replays). Where: S2, S3, S4.
- W3 A data token (P2/P3) reaches an `/admin` operation, or an admin action can be triggered through a
  data route. Where: S1, S5.
- W4 Ledger integrity: a transfer applied twice, a user balance below zero, money created or lost across
  shards (2PC holds, retries, idempotency keys reused with another body, slot moves), or money created
  by a token below ledger level `system`. Where: S4. Source: README "Guarantees", docs/api.md "Ledger".
- W5 Data served from the wrong place: a read cache entry, snapshot, replayed idempotent result or
  restored copy that shows one application's or one version's data where another's is expected, or a
  read cache answer that is staler than docs/api.md allows. Where: S2, S3, S5.
- W6 Client library: a P4 string (key, account id) changes the method, path or route of the request the
  client sends, or a client retry applies a write twice. Where: S6.
- W7 CI: a fork PR (P6) runs with the deploy's secrets, or input injection into a CI run.
  Where: S7.

## Not wanted

- N1 Denial of service by an authenticated client within its rate limit. Reason: accepted risk. Source:
  SECURITY.md.
- N2 Anything that needs the Cloudflare account itself. Reason: trusted principal. Source: SECURITY.md.
- N3 Deleted values staying in R2 backup history for 30 to 37 days (and the bytes of a large write that
  never committed, until the orphan sweep and the trash delete them, 33 to 34 days). Reason: documented
  behaviour with an erasure procedure. Source: SECURITY.md, docs/runbook.md "Erasing data".
- N4 A revoked or replaced client token working for up to about two minutes. Reason: per-isolate cache
  of client records over eventually consistent KV; rotate by creating the new client first. Source:
  `src/clients.ts` header, docs/api.md, docs/runbook.md.
- N5 Keys shared between clients: two clients that use the same key, or the same idempotency key, see
  each other's writes. Reason: scopes limit what a token may touch; they are not namespaces. Source:
  docs/api.md "Per-client tokens and scopes".

## Validation

- V1 A finding names the request (method, path, headers that matter), the token class that sends it
  (P1 to P5), and the handler path from `src/index.ts` `route` to the operation.
- V2 Behaviour can be checked with the workerd test suite: `npm run check` (vitest in workerd with the real
  Durable Objects, KV and R2 simulators). Write-heavy checks never run against production.

## Surfaces

### S1 Edge: routing, rate limit, authentication

- paths: `src/index.ts`, `src/auth.ts`, `src/clients.ts`, `src/rate-limit.ts`, `src/http.ts`, `src/config.ts`
- reached by: P1, P2, P3, P5
- input: the whole request
- invariants:
  - I1 Every path except `/health` passes `requireBearerToken` and `enforceRateLimit` before any routing: a failed
    authentication counts against its address (so guessing tokens is throttled), an authenticated request against
    its client, and a service-binding call against its caller name.
    Enforced: `src/index.ts` `route`; checked by semguard `authenticated-routes`.
  - I2 `/admin` paths require `ADMIN_TOKEN`(`_NEXT`); other paths require `API_TOKEN`(`_NEXT`) or a client
    token; neither opens the other. Enforced: `src/auth.ts` `secretFor`, `requireBearerToken`, `src/index.ts`
    `route`; checked by semguard `admin-token-routes` (the token is chosen by `ADMIN_PREFIX`, only that branch
    reaches the admin routes, each secret and the client-token lookup sit in their own scope's branch).
  - I3 Token comparison is constant time over SHA-256 digests. Enforced: `src/auth.ts`; checked by semguard
    `constant-time-secret-compare`.
  - I4 Client tokens are stored only as hashes; a revoked client is refused once cached records expire
    (N4). Enforced: `src/clients.ts` `clientOfToken`, `deleteClient`.
- sinks: every handler.

### S2 Key-value and batch routes

- paths: `src/routes-kv.ts`, `src/routes-batch.ts`, `src/kv.ts`, `src/kv-coordinator.ts`, `src/read-cache.ts`,
  `src/large-values.ts`, `src/router.ts`, `src/shard-map.ts`, `src/validation.ts`, `src/scope.ts`
- reached by: P2, P3 (with P4 strings inside)
- input: key (path), prefix and paging parameters, `If-Match`/`If-None-Match`, TTL, idempotency key, body
- invariants:
  - I5 Every key named by a request, and every listing prefix, is checked against the token's prefixes
    before any shard is called. Enforced: `src/scope.ts` `requireKeys`, `requirePrefix`; checked by semguard
    `scoped-data-routes` (a check runs before any shard, coordinator, read cache or R2 call on every path from
    a data route handler; which keys it names is left to review and tests).
  - I6 Reads at a snapshot, conditional writes and idempotent replays answer only for the same key and
    request. Enforced: `src/kv.ts`.
- sinks: shard SQL, R2 large-value objects, Cache API entries.

### S3 Transactions

- paths: `src/routes-transactions.ts`, `src/kv-txn.ts`, `src/coordinator.ts`, `src/holds.ts`
- reached by: P2, P3
- input: read set with versions, write set, snapshot, idempotency key
- invariants:
  - I7 Every key in `reads` and `writes` is checked against the token's prefixes. Enforced:
    `src/routes-transactions.ts`, `src/scope.ts`; checked by semguard `scoped-data-routes`.
  - I8 A commit applies all writes or none, only if every read is still at its version. Enforced:
    `src/kv-txn.ts`, `src/coordinator.ts`.
- sinks: shard SQL across slots.

### S4 Ledger

- paths: `src/routes-ledger.ts`, `src/ledger.ts`, `src/coordinator.ts`, `src/holds.ts`, `src/audit.ts`
- reached by: P2 (by ledger level), P3
- input: account id, kind, transfer from/to/amount/id
- invariants:
  - I9 Opening a `system` account, or transferring out of one, needs ledger level `system` (both create
    money); other transfers need `write`; reads need `read`. Enforced: `src/scope.ts` `requireLedger`,
    `src/routes-ledger.ts` `putAccount`, `requireSystemToDebitSystem`; checked by semguard `scoped-data-routes`
    (that a check runs first, not which level it asks for).
  - I10 A user account never goes below zero; a transfer id moves money at most once. Enforced:
    `src/ledger.ts`, `src/coordinator.ts`.
- sinks: balances and entries in shard SQL.

### S5 Operator routes, backup and restore, slot moves

- paths: `src/routes-admin.ts`, `src/routes-backup.ts`, `src/backup.ts`, `src/restore-keys.ts`,
  `src/cluster-restore.ts`, `src/promotion.ts`, `src/slot-moves.ts`, `src/slots.ts`, `src/slot-data.ts`,
  `src/partition.ts`, `src/directory.ts`, `src/shard.ts`, `src/changelog.ts`, `src/digest.ts`,
  `src/migrations.ts`, `src/orphan-sweep.ts`
- reached by: P5 (and internally by alarms and the hourly Cron Trigger)
- input: shard names and suffixes, times, shard counts, config JSON, client names and scopes
- invariants:
  - I11 Only `ADMIN_TOKEN` reaches these routes (I2), and no data route reaches an operator action (the
    admin route modules, restore, audit, client and config functions, the Directory's and shards' operator
    methods). Live shards refuse restore-delete. Enforced: `src/routes-backup.ts`, `Shard.discardCopy`; checked
    by semguard `admin-token-routes`.
  - I16 The orphan sweep never trashes an object that a version in a shard of the map refers to, that is
    in a shard's trash, or that is under a day old, and deletes nothing itself: what it trashes waits out
    the 32-day grace period like a collected value. POST /admin/orphan-sweep only runs it sooner; it takes
    no input. Enforced: `src/orphan-sweep.ts`, `src/kv.ts` `blobIdInUse`, `trashOrphans`; modelled in
    `specs/large-values.spock` and `specs/orphan-sweep.spock`; that the sweep deletes nothing itself, and
    that only `src/backup.ts`, `src/large-values.ts` and `src/shard.ts` put or delete R2 objects at all, is
    checked by semguard `r2-writers`.
  - I17 During and after a slot move, at most one shard accepts writes for the slot, only the shard the
    Directory's map names does, and no acknowledged write is lost, whatever order the Directory's calls
    arrive in: every slot call carries the move's id and a fence, and a shard refuses one older than the
    newest it accepted for the slot, so a call a crashed Directory step left in flight cannot freeze,
    reopen, overwrite or activate anything once a later step or the abort reached the shard. An aborted
    move's source serves again even when its target is gone for good. Enforced: `src/slots.ts`
    `requireOwned`, `src/slot-moves.ts` `requireFresh`, `requireNewerMove`, `src/shard.ts` (the slot
    calls), `src/directory.ts` (`moveOn`, `abortMove`); modelled in `specs/slot-moves.spock`.
  - I18 A restore from R2 that succeeds gives exactly the source's state at the LSN it reports, never a
    state with a missing log taken as nothing to replay, and every point inside the retention window stays
    restorable: a snapshot is complete only once the log to its end is in R2, a restore replays from the
    snapshot's start, and pruning keeps the log after the base's start. Enforced: `src/backup.ts`
    `writeSnapshot`, `restoreFromBackup`, `pruneBackups`; modelled in `specs/backup-restore.spock`.
  - I19 A cluster restore's copies, whatever points of their logs each stops at within `MAX_CLOCK_SKEW_MS`,
    end with no hold and every transfer either whole or absent, so the audit passes; otherwise they are not
    promotable. Enforced: `src/cluster-restore.ts` (`closeCut`, settling, `auditCopies`); modelled in
    `specs/cluster-restore.spock`.
  - I20 Promoting a restored copy never issues a version twice for different values (the copy's commit
    sequences jump past what the fenced source reported in the fence's transaction) and never leaves two
    shards owning a slot (the source is fenced first). Enforced: `src/promotion.ts`, `Shard.fenceForPromotion`,
    `promoteCopy`, `src/directory.ts` (`advancePromotion`); modelled in `specs/promotion.spock`.
- sinks: R2 backups, R2 large-value objects (trash), shard replacement, shard map, runtime config.

### S6 TypeScript client

- paths: `client/src/**`
- reached by: P4 (through an application)
- input: keys, account ids, values, options passed by the application
- invariants:
  - I12 Keys and ids are percent-encoded into the path. Enforced: `client/src/index.ts`.
  - I13 Retries reuse one idempotency key per call. Enforced: `client/src/index.ts`.
- sinks: the HTTP request to stratadb.

### S7 CI and release

- paths: `.github/workflows/**`, `.github/dependabot.yml`, `scripts/**`, `deploy/*.json`, `wrangler*.jsonc`
- reached by: P6, P5
- input: PR code, workflow dispatch inputs (load test durations, budgets)
- invariants:
  - I14 Pull request code never runs with secrets or on a runner that deploys: every pull request (forks,
    branches of this repository and Dependabot alike) runs the gate on a GitHub-hosted runner with a
    read-only `GITHUB_TOKEN` and no environment, and the self-hosted runners chosen by `RUNNER`, when set,
    take jobs only from workflows on `main`. Enforced: the runner group's workflow restriction (or, while
    `RUNNER` is unset, no runner access at all), approval for fork pull requests, docs/deploying.md
    "Self-hosted runners"; the `runs-on` expressions in `.github/workflows/` only choose, since a pull
    request can edit them.
  - I15 Secrets live in GitHub environments (`production`, `monitoring`), never as repository secrets, and
    every environment admits only `main` (deployment-branch rule). `production` (the deploy, the restore
    drill, the load test and the deploy guide check) waits for a required reviewer; the client is
    published only from the `npm` environment, which npm's trusted publisher requires, so no npm token
    exists. Every workflow's `GITHUB_TOKEN` is `contents: read` (plus `id-token: write` for the client
    publish), and checkouts keep no credentials. Enforced: `environment` in `.github/workflows/*.yml`,
    the repository's environment settings, docs/deploying.md "One-time setup".
  - I22 The production deploy finishes with the read-only smoke test only: nothing a workflow runs writes
    test data to production, and the load test and the deploy guide check deploy their own throwaway
    Workers (`stratadb-loadtest`, `stratadb-guide`), which `scripts/teardown.mjs` deletes by those names
    only. Enforced: `.github/workflows/deploy.yml`, `scripts/smoke.mjs --read-only`,
    `scripts/teardown.mjs`.
- sinks: Cloudflare deploys, npm publish.

## Global invariants

- G1 Request paths of data routes, which contain keys, are never logged or sent to metrics: metrics carry
  a fixed route name. Enforced: `src/observability.ts` `routeNameOf`, `src/index.ts`; checked by semguard
  `no-logged-secrets`.
- G2 No CORS headers are sent. Enforced: absence in `src/`; checked by semguard `no-cors-headers`.
- G3 The Worker and its Durable Objects make no outbound network requests (no `fetch`, socket or WebSocket):
  nothing a request names can make the service call a URL. Enforced: absence in `src/`; checked by semguard
  `no-outbound-requests`.
