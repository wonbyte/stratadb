# Changelog

Notable changes to the stratadb server and to the TypeScript client
(`@wonbyte/stratadb-client`). The server is deployed by hand from `main`;
the client is versioned with [Semantic Versioning](https://semver.org) and
published to npm by GitHub Actions when its version in `client/package.json`
changes.

## Server

### Unreleased

- Change sets: an `Idempotency-Key` is now each client's own. Two clients
  without key prefixes that used the same key met a 409
  `idempotency_conflict`; both are staged now. No migration.
- Sagas: a step whose keys cannot be read says why in its `error`, and
  one refused for good fails at once and the saga compensates. Before,
  both were read again every 30 seconds until the saga's deadline, and
  nothing showed why.
- A request with a minted token, from an address over its limit for
  failed authentications, counts once against that limit, not twice.
- Operator console: an answer that arrives after its dialog was closed no
  longer shows in the next request's dialog, where it hid Send and read
  as that request's answer; the status line says it instead. Once a
  request is sent, Cancel reads Close.
- Docs: a client's budget counters go by its name, so deleting and
  creating it again does not reset them (no change in behavior).
- Checks: every spec in `specs/` now has invariants proved by
  induction, not only searched at a small size (`proved`): among them
  transfers for any number of attempts and messages, slot moves for any
  number of moves, writes and faults, and the change
  push, the export and the change feed for any number of commits. The
  quicker proofs run in `npm run check`; five slow ones are in
  `specs/proofs/` (`npm run proofs`, and a workflow that runs when a spec
  changes). Liveness and the models of a rewound shard stay
  searched (docs/architecture.md, "How it is verified"). No change to the Worker or the client.
- Checks: spock 0.20.0 (was 0.19.0), pinned by SHA-256 in
  `scripts/tool.sh`; every model searched gives the same verdict, and
  the read cache's proof, which the new solver could not finish, is
  restated (`specs/read-cache.spock`). Two promises that hold step by
  step, with its new `guarantees`, each with the bug that breaks it: a
  saga is stuck only after a call failed, went unanswered or aged
  (`stuck_after_trouble` in `specs/saga.spock`), and the export skips
  records only after a send failed (`skips_after_failure` in
  `specs/export-log.spock`).
- Checks: the queue and the idempotency-key rules are now checked
  against their models as the lease rules are
  (`test/kv/queue-trace.test.ts`, `idempotency-trace.test.ts`; runs
  under `specs/traces/`), and three more models are proved by induction
  (`proved` in `specs/queue.spock`, for any number of attempts;
  `lease.spock`, for a run of any length; `kv-idempotency.spock`, for
  any number of slots), each with the stronger invariant that carries
  the proof.
- Checks: three models are now proved by induction for every value of
  a constant, not searched at one size (`proved` in
  `specs/alarm-kept.spock`, `promotion-commit.spock` and
  `transfer-paths.spock`); and the real lease rules are checked against
  their model: `test/kv/lease-trace.test.ts` records runs of them,
  committed under `specs/traces/lease/`, which `spock trace` checks
  against `specs/lease.spock`.
- Checks: spock 0.19.0 (was 0.18.0), pinned by SHA-256 in
  `scripts/tool.sh`; every model passes unchanged. New models of bugs
  fixed since: a lease or queue call recorded under a prepared
  transaction's idempotency key (`specs/kv-idempotency.spock`), a
  refusal the shard throws leaving a saga's step in doubt
  (`specs/saga.spock`), an alarm moved later by each write or by the
  end of a run (`specs/alarm-kept.spock`, new), and a change of
  placements taken for a promotion's commit
  (`specs/promotion-commit.spock`, new).

Fixes from two independent reviews of 0.2.0. Rolling back to 0.2.0 or
to the release before client ids is safe (`npm run rollback`): no
migration, and every new RPC argument and slot page field is optional.

- **Fixed: an undo could delete the large value it had just restored.**
  When the first send of an undo's commit applied and its answer was
  lost, the resend answered `replayed` and the undo discarded its fresh
  copies in R2, which the commit refers to: the key's bytes were gone.
  Copies are now discarded only when no send of the commit had an
  unknown outcome; the orphan sweep collects what is left over.
- **Fixed: an undo read every large value into memory at once.** Up to
  16 values of 25 MiB went over the isolate's limit. They are copied one
  at a time and streamed, their size and MD5 checked as before.
- **Fixed: a hold on an absent key could be lost, and a sound commit
  refused.** A branch's proposal or a longer wait now extends a standing
  hold after garbage collection raised the slot's floor; a branch's
  holds go with its slot in a move or a placement's carve; and a saga
  holds a key it deleted from the delete's own version. A hold that
  could prove nothing is still never made. A stale hold is dropped with
  its key range, so that it proves nothing if the keys come back.
- **Fixed: a slot move forgot who held a lease or claimed a queue
  item**, so another client could release or ack it by its token. Slot
  pages carry both, and a test compares every tracked table's columns
  with what the pages carry.
- **Fixed: collection could bring an older value back** when a clock
  stepped back between a write and the delete after it. A key's deletion
  or expired value is now collected only once no older version is left.
- **Fixed: `POST /tokens` failed (500) for a scope whose metadata passed
  KV's 1,024 bytes**, and kept the token's place under the cap. Such a
  scope is read from the token's record when listed, and a mint KV
  refused gives its place back (one whose outcome is unknown keeps it).
- **Fixed: a change set an OAuth grant proposed was held while OAuth was
  off**, for ever if it stayed off, and once it was on again could end
  `conflicted` although it was written. Approving one while OAuth is off
  is now refused (403 `forbidden`; it stays `pending`), one approved
  before is settled at once, and a deleted client or revoked grant is
  seen first, OAuth on or off (for sagas too).
- **Fixed: a change set with no outcome for a day could end `conflicted`
  with its writes in**, its commit's record forgotten by the shard. 23
  hours after the approval it is not sent again and ends `applied` with
  the failure `transaction_not_prepared` and null versions, for the
  operator to check the keys.
- **Fixed: a client created again saw the earlier one's change sets and
  sagas**, could cancel its sagas and was answered them for a reused
  `Idempotency-Key`. They are another client's now: 404, not listed, and
  409 `idempotency_conflict`.
- The log line of a credential check that failed names its saga or
  change set (`sagaRef`, `changesetRef`).
- **Fixed (review): a refused create lifted a client's suspension.**
  `POST /admin/clients` cleared the name's suspension before it checked
  the request, so one refused because the name was taken (409) or the
  scope or policy was not valid (400) let the suspended client write
  again, on every shard, with no "resumed" line logged. The suspension
  is cleared only once the request is valid and the name is free.
- **Fixed (review): a lone surrogate in an MCP argument answered 500.**
  A tool argument or a resource URI with one could not be made into a
  path or a header; the request answered `internal`, "retry", for what
  can never succeed. A tool call answers `invalid_request`, a resource
  read "not found".
- **Changed (review): only the client that acquired a lease may renew
  it** (403 `forbidden` otherwise), as only it may release it: a token
  is a slot's sequence number, and `GET /leases/<name>` shows it.
- **Changed (review): the values of one request share a budget of
  pattern work.** The bound was per value, so a commit of many long
  values under a large `pattern` could take seconds of CPU before
  anything was written. Past four values' worth, the rest are refused
  with a `pattern` violation: send fewer values at once.
- **Tests no longer bound real time closely.** Four asserted that
  something took under one or two seconds of real time, and one that a
  real request finished within 50 ms; a busy runner could fail them.
- **Fixed (review): a placement changed during a promotion left the
  promoted slots unreachable.** `POST /admin/placements` and its
  `DELETE` took the map version the promotion had planned for its own
  commit; the promotion then passed for committed, purged the source and
  ended with its copy outside the map, every key of those slots
  answering 503. Both are refused (409 `rebalance_in_progress`) while a
  promotion runs, and the commit step checks the map names its copies,
  not only its version.
- **Fixed (review): a rebalance target that had been a discarded copy
  served without suspensions or feed settings.** The Directory trusted
  its note of what it had handed the shard, whose storage the discard
  had wiped. A move's target that holds no slot yet is asked what it
  has.
- **Fixed (review): an abandoned saga's unused budget stayed counted for
  a day.** Abandoning set the saga due at the end of its retention, so
  the alarm gave nothing back until then; it is due at once, as any
  ended saga.
- **Fixed (review): a branch proposal finished by a retry answered 201.**
  When an earlier attempt had staged the change set and failed before
  marking the branch, the attempt that finished it now answers 200 with
  `Idempotent-Replayed`, as the docs say of a replay.
- **docs/openapi.json corrected for branches**: when a refused proposal
  reopens the branch, `branch: null` on a replay, and the `branch` and
  `branched` fields of reads on a branch.
- **Fixed (review): a lease or queue call could break a transaction.**
  Sent with the Idempotency-Key of a multi-slot transaction prepared in
  its slot, it was recorded under that key; the transaction's commit
  there then answered `idempotency_conflict` and it stayed applied in
  its other slots only, this slot's keys locked for a day. The call is
  refused (409 `idempotency_conflict`), as a key-value write already was.
- **Fixed (review): a busy shard's alarm could be pushed back for ever.**
  Every prepare of a transfer or a transaction set the alarm a second
  from its own time, so a shard prepared on more than once a second
  shipped no change log, checked no in-doubt hold and swept nothing. A
  pending alarm is never moved later.
- **Fixed (review):** a schema `pattern` that writes half a surrogate
  pair as a `\u` escape is refused when stored (it matched nothing, so
  it refused every value); the router no longer waits after its last
  attempt on a moving slot.
- **Fixed (review): a saga's transfer between two accounts of one shard,
  refused for good, was retried until the saga was stuck.** The shard's
  refusal (`insufficient_funds`, `account_not_found`, a balance limit)
  counted as an unknown outcome. It fails the step, and the saga
  compensates, as it did when the accounts were on two shards.
- **Fixed (review), smaller:** the Directory's alarm no longer pushes
  back a move planned while it was syncing settings; a saga's `cancel`
  is kept when its step fails while the cancel is recorded; a transfer
  being aborted before its approval no longer answers that it waits for
  one; the export reports a gap as soon as nothing is left above its
  cursor.
- **Docs, OpenAPI and MCP schemas brought in line with the routes
  (review).** The runbook said deleting a client ends its suspension (it
  is kept; a client created again starts free). `docs/openapi.json`:
  a branch write's `If-Match` takes the branch's own ETag (`"b<n>"`) and
  no binary body; a read version is at least 1 and a staged write's
  `ttl` has its maximum; a saga's compensation is stated per step kind;
  `If-None-Match` on a delete is described as a delete's. MCP: the tool
  table lists `search`; `if_version`, a commit's read versions and
  `writes`, a transfer's `amount` and the `by` of `kv_changes` and
  `kv_undo` state the routes' bounds; the `reconcile_ledger` prompt
  names `nextAfter`; the ledger entries resource is the oldest page, not
  the newest. Smaller corrections to the suspend answer (`version`), the
  activity log of a deleted client, schema depth and `candidateSummary`.
- **A saga plan refuses a read at version 0** (400), which before failed
  the step at its commit. `POST /admin/clients/<name>/suspend` takes
  `forSeconds: null` as it takes `until: null`.
- **Changed (review): `GET /changesets/<id>` answers 404, not 403, to a
  minted token whose scope does not cover the change set's keys**, as
  the docs say of any other id and as a saga already did: the 403 told
  the token that the id exists.
- **Operator console (review):** a path with a `.` or `..` segment is
  refused before the token is sent (none is built today).
- **Stricter repository checks.** `scripts/semguard.sh baseline` refuses
  while a denying rule is violated, and the check refuses a baseline that
  accepts one. The warning ratchet compares counts per rule and file, so
  an edit that only shifts code needs no new baseline and a new warning
  can no longer take the place of one fixed in another file. `admin-token-routes`
  covers every data route module, new ones by default;
  `domain-errors-not-thrown-over-rpc` every file of the Directory; and
  `client-identity-by-id` destructured creation times and SQL text.
- The runbook says how to change the OIDC settings after a rollback past
  0.2.0.

### 0.2.0 (2026-12-20)

- **A client is told apart by a random id, not by its creation time.**
  "The same client" was its name and its record's `createdAt`, so a
  client deleted and created again in the same millisecond was taken for
  the old one: its minted tokens, OIDC bindings, OAuth grants, the
  credential a saga or change set recorded, and its branches stood for
  the new one. Each new client record now has an id ("c" and 128 random
  bits, `src/core/client-id.ts`; a record from before reads as
  `t<createdAt>`), and every binding records it beside the creation
  time. The rule, in one place (`sameClient`): a binding is compared with
  the client by its id when it recorded one, else by its creation time,
  as before. So a binding made before this release, or by the release
  before during a rollback, stands as it did, and a shard asked by a
  Worker of the release before (no id sent) compares by creation time;
  every binding this release makes is checked by id. Branches keep the
  id in a nullable `client_id` column (shard migration 43, expand only).
  No answer changes: the id is never shown. A new semguard rule,
  `client-identity-by-id`, keeps a client's creation time from being
  compared anywhere else (THREAT-MODEL.md, I87). Expand-then-contract:
  the bindings still write the creation time (`parentCreatedAt`,
  `clientCreatedAt`, `createdAt`, `client_created_at`), which the release
  before reads and this one reads for a binding with no id; a later
  release can stop writing it (the contract step) once no binding
  without an id can still be live.

- **The MCP endpoint, the Coordinator and the saga engine split into
  smaller files, with no change in behaviour.** The MCP tools moved out
  of `src/routes/mcp.ts` into `mcp-tools.ts` and `mcp-tool-kit.ts`; the
  Coordinator is now a class chain (`transfers.ts`, `approvals.ts`, then
  `coordinator.ts`, the class bound) and the saga engine another
  (`saga-store.ts`, `saga-sends.ts`, then `sagas.ts`, with its types in
  `saga-types.ts`). Every export, RPC, answer, log line, metric and table
  is as before, and the semguard rules that name these files cover the
  new ones.
- **Fixed: an approved change set an OAuth grant proposed was applied
  while OAuth was off.** A saga started through a grant takes no step
  while `oauthEnabled` is off; a change set's apply checked that the grant
  stands, not that OAuth is on, and so applied while it was off. Both now ask one
  check, `credentialStanding` (`src/coordinator/gate.ts`): the change set
  stays `approved` and is tried again later, as when its credential
  cannot be read.
- **Budget tests no longer depend on the time of day.** The saga
  budget tests and the agent evaluation's `budget_exceeded` scenario
  spent a budget without the start-early wait the other budget tests use
  (`startEarlyInBudgetWindow`), so one that ran across the end of an hour
  or a UTC day could fail. They now wait, when needed, until the window
  has room.
- **A warning ratchet for semguard.** The packs' warnings failed
  nothing, so a new one (a cast, a nested closure) went unseen unless the
  count was compared by hand. `scripts/semguard.sh check` now fails on a
  warning `.semguard/baseline.json` does not accept, and on an accepted
  one that is gone, until the baseline is rewritten
  (`scripts/semguard.sh baseline`). The baseline takes in every warning
  the code has today (CONTRIBUTING.md, "Security rules").
- **Fixed (security audit): a transfer's budget given back after the
  server's own retry.** A transfer (or a saga's start) whose first send
  committed and lost its answer was retried inside the Worker, answered
  replayed, and its reservation given back as if an earlier request had
  counted it: the money moved uncounted. A replay now gives the
  reservation back only when the call that answered it was sent once.
  A test also no longer leaves to chance which shard a missing account
  of "gives back a transfer that moved nothing" lands on.
- **Fixed (security audit): minted tokens of an earlier client of the
  same name were listed and counted.** `GET /tokens` and the 100-token
  cap counted every live token under the name, so a client deleted and
  made again saw (and was capped by) tokens the old record minted, which
  no longer work. A minted token's KV metadata now keeps the parent
  record's creation time, and both filter on it; tokens minted before
  this are listed as before until they expire.
- **Fixed (security audit): a branch outlived its client.** Branches,
  their `Idempotency-Key` records and the per-client branch cap were
  keyed by the client's name alone, so a client deleted and made again
  under that name could read, write and propose the old client's
  branches. They are now bound to the client record's creation time
  too (shard migration 42); branches made before it keep the name
  alone.
- **Fixed (security audit): a claim or lease let go by another client.**
  Claim and fencing tokens are a slot's sequence numbers, and a suspended
  client may still ack, release and release leases, so a suspended client
  that guessed another's token could let go of its work. An ack, release
  or extension now needs the client that claimed the item, and a lease's
  release the client that acquired it (403 `forbidden` otherwise). Kept
  in new nullable columns (shard migration 41); claims and leases made
  before it are let go by their token alone, as before.
- **Fixed (security audit): two small robustness gaps.** A Worker
  isolate kept the promise of an imported OIDC key, so one import that
  never finished (its request cancelled) could hold every later OIDC
  request on that key; it now keeps only the imported key. An MCP tool
  call whose idempotency key or id holds a line break, NUL or a
  character past U+00FF is refused as `invalid_request` before a header
  is built, instead of failing in `new Headers`, whose error could quote
  the value into the log.
- **Fixed (security audit): a change set outlived its proposer's
  credential.** An approved change set is now applied only if the
  credential that proposed it still stands, as a saga's step is: a
  revoked or expired minted token, a revoked OAuth grant, a client
  deleted or created again, or a rotated `API_TOKEN` value ends it
  `conflicted` (`failure.code` `forbidden`), nothing written. Kept in a
  new nullable column (coordinator migration 14); change sets staged
  before it are applied as before.
- **Fixed (security audit): a saga outlived an `API_TOKEN` rotation.** A
  saga started with `API_TOKEN` now keeps a 64-bit fingerprint of the
  value presented, and compensates at its next step once neither
  `API_TOKEN` nor `API_TOKEN_NEXT` has it. Sagas started before this
  release keep no fingerprint and run on as before.
- **Fixed (security audit): a saga through OAuth while OAuth is off.** A
  saga started through an OAuth grant went on taking steps after the
  operator turned `oauthEnabled` off; it now waits (its step's error is
  `unavailable`) until OAuth is on again, or compensates at its deadline.
  The docs no longer call the switch a revocation: it refuses OAuth tokens
  while off and revokes nothing.
- **Changed (security audit): a Workers OIDC token may not mint tokens.**
  `POST /tokens` with one answers 403 `forbidden`: a minted token would
  outlive it, and the issuer or key it was trusted by, by up to a day.
  It still lists and revokes its client's minted tokens.
- **Fixed (security audit): credentials bound to the record presented.**
  A minted token, a saga and an OAuth consent were bound to the client
  record read again by name after authentication, so a request that
  authenticated just before its client was deleted and created again
  bound them to the new client. They now take the creation time of the
  record the token matched. A token whose OAuth grant the Worker found
  standing a moment ago is answered without the failed-auth throttle, as
  a known client token is.
- **Fixed (security audit): a revoked credential's leftovers.** A saga
  started through an OAuth grant made with `API_TOKEN` ran on after the
  grant was revoked (its client has no record, and the check stopped
  there); it now compensates, as for any other revoked grant. A saga step
  no longer starts when its credential's records cannot be read: it waits
  and is tried again. Revoking every grant of a client also deletes its
  authorization codes not yet redeemed, which could still be exchanged for
  a new grant (one missing, too, from the operator's listing of every
  client's grants). The rotation of `API_TOKEN` in docs/deploying.md and the
  runbook now ends with revoking its OAuth grants, which rotating it does
  not do.

- **Changed (security audit): deleting a suspended client keeps it
  suspended.** Deleting a client lifted its suspension at once, while
  other Workers still accepted its token for up to two minutes, so an
  agent suspended and then deleted could read and write again in that
  window. The suspension now stays; creating a client of that name again
  clears it, so a new client still starts free.

- **Fixed (security audit): minted tokens.** At most 100 live minted
  tokens per client is now counted in the client's Budget object (Budget
  migration 5, a new table) rather than read from an eventually consistent
  KV list, so two mints at once cannot both take the last place. Looking a
  minted token up keeps made-up tokens apart from live ones, so a flood of
  them cannot push live records out of memory, and skips the failed-auth
  throttle for a token seen live recently, as for client tokens.

- **Fixed (security audit): the failed-auth throttle behind Pseudo
  IPv4.** With the zone's Pseudo IPv4 setting overwriting
  `cf-connecting-ip`, the throttle keyed on the made-up IPv4 address, one
  per IPv6 address, so a caller could rotate through its /48. It now reads
  `cf-connecting-ipv6` first.

- **Threat model:** its `paths:` lines name files only, as the
  security-audit skill reads them; the functions and routes they named
  are on a `where:` line.

- **Fixed: an idle shard woke itself every second, for ever.** Its alarm
  swept lost-leg tombstones in a write on every run, and every write arms
  the alarm again, so a shard with nothing to do still ran its alarm once
  a second. The sweep now runs only when a tombstone is due, and an idle
  shard's alarm stays unset once its log has shipped. Modelled in
  `specs/shard-alarm.spock` (`sweeps_always`); semguard
  `alarm-writes-when-due` checks that the alarm writes only under a test
  of whether anything is due, and `migrations-at-start` that objects
  migrate only when they start (a coordinator checking its schema inside
  a transaction could have lost the migration to a rollback).

- **Faster: the write path, queues, listings and coordinators.** Every
  key-value write collected its slot's expired values with a query that
  read every version of the slot; shard migration 40 adds the index it
  needs (`kv_versions_by_slot_expiry`), and indexes for a queue's live and
  claimed items (`queue_items_live`, `queue_items_claimed_by_lapse`), so a
  claim reads neither dead items nor every claimed one. A listing of keys
  without values no longer reads the values. A single-key write reads its
  current version once (it read it twice), and an idempotency key not
  seen before costs one statement (it cost two). Coordinators migrate
  their schema once, on start, instead of checking it on every call, and
  so does a client's Budget object. The two two-phase commits (transfers,
  multi-slot key-value commits) share one driver
  (`src/coordinator/two-phase.ts`), which reads the record once per phase
  (it read it three or four times). A token is hashed once per request,
  and the deployment's own secrets once per isolate. A search across
  shards checks which answers cover which slots in linear time.

- **Fixed: a promotion whose sources could not all be fenced retried for
  ever.** A fence is refused on a slot holding a multi-slot transaction's
  part being decided, and a source may be out of reach; the Directory
  retried with no end, and in a cluster promotion the sources fenced first
  stayed unavailable all that time. A promotion still fencing after 60
  seconds is now abandoned: every source serves its slots again and the
  request answers 409 `promotion_refused`; send it again once the cause is
  gone. Directory migration 14 records when fencing began (a promotion
  stored before it gets its deadline from when this code first steps it).
  Modelled in `specs/promotion.spock` (`fence_deadline`,
  `no_fence_deadline`); semguard `promotion-activates-unmarked` checks that
  the move to activating loses to the mark.

- **Fixed: a branch's proposal could write over a base key created and
  deleted again since the branch wrote it.** A branch recorded a key the
  base did not have as just "absent", and only from the proposal on was
  the key required never written. A key the base created and deleted in
  between read as absent again, and the approval wrote the branch's value
  over a base the agent had never seen. The branch now records the slot
  sequence it read the key absent at, holds the key from then on (garbage
  collection keeps what the check needs, and a slot move holds it again on
  the target), and the proposal answers `transaction_conflict` with
  `"now": null` for such a key. Deleting it on the branch and writing it
  under `If-None-Match: *` rebases it onto the base as it is now. Shard
  migration 39 adds the column; a row written before it is checked from
  the proposal on, as before. Modelled in `specs/branches.spock`
  (`absent_by_value`); semguard `branch-keys-record-base-seq` checks that
  every row inserted names the column.
- **Fixed: an operator could approve a transfer in maintenance mode.**
  `POST /admin/approvals/<id>` with `approve` committed the transfer while
  every other write answered `read_only`. It is now refused the same way
  (a rejection still goes), as are a change set's approval and a saga's
  retry or cancel; semguard `admin-decisions-refuse-read-only` checks
  each such call.
- **Fixed: a repeated promotion purge pushed a second marker with
  `maxSeq: 0`.** The push marker is now recorded only while the shard
  still holds the slot. A consumer should keep the highest `maxSeq` seen
  for a slot.
- **Changed: `GET /admin/approvals` and `GET /admin/changesets` list at
  most 100 pending entries**, oldest first, instead of reading them all.
- **Changed: the search index's lag count reads at most 20,000 change
  records in one pass**, so a far-behind index reports a lower bound
  instead of scanning its whole backlog per prefix.
- **Fixed: a transfer id used again could move money past a spend
  budget.** A budget counted a transfer once per transfer id and day. The
  ledger remembers an id per account, so the same id between two other
  accounts is a new transfer, and it was granted on the first one's count,
  whatever its amount. A transfer is now counted by its id, accounts and
  amount together. And a count that a second request of the same transfer
  was granted on is no longer given back when the first is refused or
  answered as a replay, so two concurrent requests cannot move money with
  nothing counted (Budget migration 4, a column with a default).
- **Fixed: the OAuth endpoints reached Budget objects before the
  residency check.** With `oauthEnabled` on and the configured
  jurisdiction differing from the recorded one, `/oauth/token` and an
  OAuth access token on any route created and read a client's Budget
  object in the configured jurisdiction while every other request was
  refused. Both are now refused first (503 `misconfigured`).
- **Fixed: sagas.**
  - A step held before it was ever sent (maintenance mode, or its client
    suspended) was sent once the hold lifted even after a cancel, the
    deadline or the credential's revocation. It is now skipped, and the
    saga compensates what it applied. A value's `ttlMs` in a held step
    counts from when the step leaves.
  - A derived compensation put back a key the step had deleted if the key
    was absent again, though someone had written and deleted it since. It
    now also requires the key never written since the step's delete (as
    change sets do), and the saga is stuck for an operator otherwise.
  - A step refused only because another transaction held one of its keys
    while committing was failed and the saga compensated. It is planned
    again later.
  - A step with a derived compensation whose overwritten values would not
    fit in its record is refused (`payload_too_large`) instead of retried
    until the saga's deadline.
- **Fixed: change sets.** An approved change set refused only for another
  transaction's lock ended `conflicted` though no key had changed; it now
  stays approved and is applied by the alarm. And the coordinator's alarm
  no longer fires in a loop while an apply outlives its recovery delay.
- A multi-slot commit's coordinator record is kept five minutes longer
  than the shards' records of its parts, so a retry at the 24-hour
  boundary cannot begin again with only some parts remembered.
- The request metric and log line record the method as one of HTTP's
  names, or `OTHER`.
- `examples/queue-consumer` applies a delete it learns of through a `gap`
  (it compared against sequence 0 and kept the old value), and stores a
  large value deleted since its change as deleted.
- A shard asks the shards of tenant placements too before it deletes a
  trashed large value's object, as the orphan sweep does.
- A key schema's `pattern` looks a character up in a class by halving,
  not by scanning it: a class of hundreds of separate characters under a
  counted repeat cost seconds per value, far past the pattern work budget.
- **MCP tool calls are logged under the agent's trace.** The `mcp tool
call` and `mcp resource read` log lines carry `traceId`, the trace id of
  the `/mcp` request's W3C `traceparent` (or the request's own), as its
  `request` line already did, so an agent traced with Cloudflare's agent
  tracing finds its tool calls in stratadb's logs. Only the trace id is
  logged; a malformed header is ignored. docs/agents.md, "Tracing your
  agent", says how to send it, and why to turn off recording of stratadb's
  tool calls' content in the agent's traces.
- **A change set no longer applies over a key created and deleted again
  since it was staged.** A key the diff showed absent had only to be
  absent at the approval; it must now also never have been written since.
  The shard keeps such a key's deletion while the change set waits (a
  new hold, shard migration 38, `kv_absent_holds`: not backed up and not
  moved with a slot), and the change set conflicts. Where that record is
  gone (a slot moved since), the change set conflicts once older versions
  were collected rather than guess. A proposal from a branch is held from
  its proposal on. The coordinator keeps where each absent key was read
  (coordinator migration 13); a change set staged before this release
  commits as before.
- **Sagas are shown only to a token that reaches all of them.** `GET`
  and `POST /sagas/<id>/cancel` and `GET /sagas` check the compensations'
  keys and the accounts a refund debits too, not only the steps'; a saga
  out of the token's scope is 404 `not_found` (it was 403 for a saga
  whose transfers needed ledger read), so that its existence is not told.
- **`POST /branches` takes an optional `Idempotency-Key`.** The same key,
  prefix and `ttlSeconds` answer the branch the first request made (200,
  `Idempotent-Replayed: true`) instead of a second branch; the same key on
  another request, or once its branch is gone, answers 409
  `idempotency_conflict`. Without a key, each request makes one, as
  before. A shard migration (37, `kv_branch_requests`, not backed up and
  not moved with a slot) keeps which branch each key made.
- **The `/admin` audit log line names the route**, with each name, id
  and key prefix as `*` (`/admin/schemas/*`), not the whole path, which
  held a key prefix for `/admin/schemas/<prefix>`.
- **Recovery backoff has a floor.** A change set, transfer or commit
  across slots that its coordinator's alarm tries again now waits at
  least the base delay, as sagas did; with an unlucky draw it could be
  tried again at once.
- **Operator console: stuck sagas.** The Reviews tab lists the sagas
  stuck for an operator (`GET /admin/sagas?status=stuck`) with the step
  and cause, and offers Retry and Abandon through the confirm step, whose
  text says when each is safe.
- **docs/openapi.json** documents a write on a branch as it answers (200
  with the write's outcome and `ETag`, never 204), the 404
  `branch_not_found` of the branch routes and the 409 `branch_closed` of
  `DELETE /branches/<id>`; a test now checks every route's listed
  statuses against docs/api.md and the refusals each route answers.
- Removed the unused Shard RPC `listRestrictions`, which nothing called.

- **`POST /kv-undo` replays from its record.** A retry with the same
  `Idempotency-Key` is answered from the first attempt's commit record:
  the same keys and versions and `Idempotent-Replayed: true`, even after
  the keys changed or the cursor aged (a dry run answers `would_replay`);
  it used to plan again and could answer `nothing_to_undo` or
  `cursor_expired`. An undo committed by an older release still plans
  again. The `cursor_expired` message now says that this request undid
  nothing. A shard migration (36, `kv_commit_notes`, not backed up) keeps
  the summary for a day beside the record.
- **`POST /admin/restore-keys` refuses a copy that does not hold the
  keys** by the current map (400 `invalid_request`, before any read): keys
  a tenant placement holds come back only from a copy of the placement's
  shard, all others only from a copy of a main-map shard.
- **Branches.** A proposal the change set's coordinator refused outright
  (429, say) opens the branch again for writes; only an unknown outcome or
  an `idempotency_conflict` leaves it being proposed. A discard is no
  longer blocked by a change set the same key staged directly or from
  another branch (coordinator migration 12 stores where a change set was
  proposed from; change sets stored before it still count).
- **Change sets.** One across slots whose commit was decided but the
  record of some or every part is gone (purged before it was confirmed,
  or lost to a restored copy) ends `applied` with `failure`
  `transaction_not_prepared` and a `null` version for those parts' keys:
  decided, not confirmed, read those keys to check. It used to be sent
  again every alarm when no part was left, and to end `applied` with no
  failure when some were. A change set whose commit was settled while its
  client was suspended, and approved again after a resume, ends
  `conflicted` with `client_suspended`, not `idempotency_conflict`.
- **`POST /transactions/commit` across slots** answers an optional
  `failure` (`transaction_not_prepared`) when the commit was decided but
  the record of some part is gone: the keys answered `null` in `versions`
  are not confirmed. A saga step's `null` version can mean the same. A change set
  whose pending commit was settled as conflicted can no longer be
  committed by a late part on a shard that has not seen it
  (`settleCommitKey` leaves a stand-in record that refuses it).
- **Sagas.** A key-value step the coordinator answers
  `transaction_not_prepared` is in doubt (stuck `in_doubt`), never taken
  as failed and compensated. A compensating transfer whose outcome is unknown
  keeps its budget reservation when a saga is abandoned.
- **Tenant placements.** A carve's guard triggers are dropped once no
  slot restriction is left on the shard (an aborted carve, a purged
  slot), so later writes pay nothing for them.
- **Operator console.** `GET /admin/console` serves a web page over the
  `/admin` API, off unless the deployment sets `ADMIN_CONSOLE` to `on`
  (`cloudflare.config.ts`; a deploy, not a request, turns it on). It shows
  the shards, slots, map version, moves, a promotion, placements, feeds,
  each shard's backup and its age, the server's version, clients with
  their suspensions, budgets and minted tokens, change sets with their
  diff, transfers waiting for approval and the runtime configuration; and
  it suspends and resumes clients, approves and rejects change sets and
  transfers, turns read-only mode on and off (`PATCH /admin/config`) and
  starts and aborts slot
  moves and placement migrations, each after showing the exact request.
  The operator pastes the admin token, which stays in the page's memory
  only; the page is static, rate limited per address, with a strict
  Content-Security-Policy (script and style by hash, Trusted Types, no
  framing) and renders every value as text. Built from
  `operator-console/` by `scripts/build-console.mjs`; the check fails when
  the build is stale. New semguard rule `console-token-in-memory`; a
  browser test (`npm run test:console`, CI job `console`) with
  `playwright-core` as a devDependency. Docs: runbook "Operator console",
  THREAT-MODEL.md S20 (I80 to I83).
- **`GET /admin/clients/<name>`**: one client, with its suspension, where
  its budgets stand and its live minted tokens (never a token; only those
  minted under the client as it is now).
- **`PATCH /admin/config`**: changes only the settings named, on the
  configuration read from KV directly (not a Worker's cached copy or the
  defaults); the settings not named are written back as KV shows them at
  that location, possibly up to about 60 seconds old. Writes nothing and
  answers 503 `unavailable` when KV cannot be read, 503 `misconfigured`
  when the stored value is invalid (replace it with PUT).
- **Server versions.** The server has a release version, `0.2.0`, kept in
  `src/core/version.ts` (`SERVER_VERSION`) and held to this changelog's
  headings by a test: while this section starts with "Unreleased" it is
  the version these changes ship as. `GET /health` answers it as
  `serverVersion` (beside `version`, the Worker version id); `GET /whoami`
  (and the MCP tool `whoami`) answers `serverVersion` and `features`, the
  names of what this server serves (`activity`, `approvals`, `branches`,
  `changes`, `changesets`, `dry-run`, `leases`, `mcp`, `placements`, `queues`,
  `schemas`, `search`, `tokens`, `undo`), so that a client can tell
  before it calls a route an older server lacks. The MCP `serverInfo`
  version is the same (0.1.0 before). `/health`, which takes no
  credentials, answers the version only, not the features.
- **Sagas.** `POST /sagas` runs a plan of up to 16 steps, each a
  key-value commit or a ledger transfer with its compensation (`restore`,
  the default for a key-value step: its keys put back unless written
  since; an explicit commit or transfer; `none` for the last step), to
  its end: every step applied (`completed`), or the applied ones undone,
  newest first (`compensated`), or `stuck` for an operator after 8
  failures in a row. Not atomic. A step's condition may name the version
  an earlier step wrote (`{ "step": n }`). Each step is stored before it
  is sent, under its own idempotency key, and one whose answer is lost is
  sent again, never applied twice; nothing is compensated while a step is
  in doubt. `GET /sagas/<id>`, `GET /sagas?status=`,
  `POST /sagas/<id>/cancel`, a dry run (`would_run`), MCP tools
  `saga_start`, `saga_status`, `saga_list`, `saga_cancel`, and the
  feature `sagas`. Steps run as the client, through its gate (activity
  routes `/sagas/step`, `/sagas/compensate`) and the shards' suspension
  check; a suspended client's saga pauses, as does every saga in
  maintenance mode; a transfer held for approval waits; a revoked
  credential (client, minted token, OAuth grant) cancels it and it
  compensates; a saga may not outlive the minted token starting it. A
  key-value step in doubt is sent again only within 23 hours (its
  idempotency record lasts a day); past that, or when a resend is
  refused on a version, the saga is `stuck` with `stuckReason:
"in_doubt"` for an operator. Lists are newest first (`/admin/sagas`:
  stuck ones first). Keys under `requireChangesets` prefixes and branches are
  refused. Budgets are reserved at submission (a write per key-value
  step, each transfer's amount), the unused given back. 16 sagas not
  yet ended per client; ended ones kept a day. Operator routes
  `/admin/sagas` (list, `?status=stuck`, cancel, retry, abandon;
  docs/runbook.md, "Stuck sagas"). A pool object's first saga creates
  the tables `sagas` and `saga_steps` (no coordinator migration); a rollback leaves them untouched
  (older code answers `/sagas` 404, and sagas resume once this release is
  back). Free when unused. Modelled in `specs/saga.spock`; THREAT-MODEL
  S19, I72-I76.
- **Agent evaluation.** `test/e2e/agent-eval.test.ts` (in the check;
  `node scripts/agent-eval.mjs` prints the scorecard) plays scripted MCP
  sessions in which a deterministic agent, reading only `retryable`,
  `hint`, `Retry-After` and the routes a hint names, must decide the right
  recovery for every error code (and recovers for real from the 19 a test
  can bring about), and fails on guidance an agent cannot act on: no
  concrete action, no wait for a retryable code, or a new key where the
  outcome may be unknown. What it
  found changed seven hints (each client-visible, docs/api.md "Errors"):
  - `unauthorized`: "Send a valid token as Authorization: Bearer; a
    revoked or expired one stays refused: ask its operator for a new
    one." (it named no way forward for a revoked token);
  - `lease_held`: "Another holder has the lease: GET /leases/<name> shows
    its expiresAt; acquire again after it, or do other work meanwhile."
    (it named `expiresAt`, which the error does not carry, without
    saying where to read it);
  - `promotion_refused`: "The copy cannot be put into service as it is:
    fix what the reason names, or choose another copy." (it named no
    action).
  - `internal`, `transaction_not_prepared` and `transfer_not_prepared`:
    "An internal error with the outcome unknown: back off, retry with the
    same Idempotency-Key, and report the requestId if it repeats." (they
    named no wait before the retry);
  - `read_only`: "The deployment is in maintenance mode and nothing was
    written: retry the write after Retry-After; reads still work." ("retry
    the write later" named no wait).
  - `branch_not_found`, `branch_closed` and `branch_full` (new in this
    release, below) were reworded before release to name what to do
    first: "create a new branch with POST /branches first"; "an operator
    must decide its change set (GET /changesets/<id>); write on a new
    branch" (it offered to send the proposal again, which another error's
    guidance covers); "Propose or discard a branch first".
- docs/agents.md, "Every error, and what to do": every error code by the
  recovery it needs.
- CI checks the client against the oldest server it supports
  (`npm run compat`, `scripts/compat-check.mjs`), on every pull request,
  and against more servers nightly. The rollback check no longer
  reinstalls dependencies when only the root package's version differs.
- Branches for agents: `POST /branches` makes a private, copy-on-write
  branch of a key prefix in the token's scope;
  `GET`/`HEAD`/`PUT`/`DELETE /branches/<id>/kv/<key>`,
  `GET /branches/<id>/kv?prefix=` and `POST /branches/<id>/batch/get`
  read and write the branch (its own writes, the live value of every
  other key; listings merged in key order) and never the live keys; a
  branch's versions have ETags of their own (`"b<n>"`).
  `GET /branches/<id>?prefix=` shows its diff against the live keys,
  `POST /branches/<id>/changeset?prefix=` proposes it as a change set
  (each key conditioned on the live version the branch first wrote it
  over, kept when the key is written again, so a live write since is
  never overwritten: 409 `transaction_conflict` with `changed`; a write
  with `If-Match` naming the live version rebases a key), and
  `DELETE /branches/<id>?prefix=` throws it away. MCP tools
  `branch_create`, `branch_diff`, `branch_propose`, `branch_discard`, and
  a `branch` argument on `kv_get`, `kv_put`, `kv_delete`, `kv_list` and
  `kv_batch_get` (`if_base_version` to rebase). A branch is its client's
  (shared with its minted tokens, each within its own scope), holds at
  most 16 keys of text up to 64 KiB, lives 60 seconds to 7 days (a day by
  default; the shard's alarm deletes it), 8 open per client per shard
  and 64 with proposed ones; it moves with its slot (a rebalance or a
  placement's carve), is not backed up, and a promotion or restore drops
  it (a promotion's answer counts the live ones, `branchesDropped`). A
  branch being proposed takes no writes, and no discard once its
  proposal staged a change set (one the coordinator refused without
  staging can be discarded: the discard holds the proposal's key at its
  coordinator, coordinator migration 11, so a proposal still in flight
  stages nothing); the change set it staged is answered even
  if the branch is dropped meanwhile. Writes on a branch pass the gate
  like any write (suspension, budgets, the kill switch, maintenance,
  read-only clients), are checked against suspensions on the shard
  (`writeAs`), and take no dry run. New error codes `branch_not_found` (404),
  `branch_closed` and `branch_full` (409). Shard migration 35 adds
  `kv_branches` and `kv_branch_keys`. A move to a shard still on an
  earlier release, or a legacy `copying` move, drops a slot's branches
  rather than carrying them. Free when unused: a request off a
  branch does nothing more. A rollback past this release fails closed:
  older code answers the branch paths 404 (docs/runbook.md,
  "Deploying"). THREAT-MODEL.md S17 (I65-I69), `specs/branches.spock`,
  semguard `branch-tables-confined`, and branches in the simulation and
  the rollback check's workload.
- The kill switch stops a client's writes at once, on every path:
  `POST /admin/clients/<name>/suspend` hands the suspension to every
  shard (placement shards included) before it answers, and each shard
  refuses the client's writes inside the write's own transaction, from
  memory, so a write pays no extra call or statement. The answer's new
  `shards` (`shards`, `reached`, `pending`, `inDoubt`) says how far it
  got; `drained: true` now means no write of the client lands after the
  answer for any client once every shard was reached and none held a
  part of the client's two-phase writes in doubt (before, only exact
  clients answered `drained: true`). `resume` hands the lifting over the
  same way and answers `shards` too. A shard the hand-over missed keeps
  the gate's protection and is reached again from the client object's
  and the Directory's alarms; the record survives slot moves, carves,
  promotions and restores (a discarded copy restored again is handed
  them before it is promoted), and a suspend or resume made by an older
  release after a rollback, like a suspension that stood before this
  release, reaches the shards once a request of the client names it to
  its object. Reads still stop within about 10 seconds. While this
  release rolls out, writes sent by Workers of the release before are
  stopped by the gate only (docs/runbook.md, "An agent misbehaves").
- Fixed: a restored copy discarded and restored again after it had been
  handed the feed settings was promoted without them, so search and the
  change push stayed off on it: a promotion now hands its copies the
  settings whatever was noted before.
  For a client off the exact path, a drained answer's `effectiveBy` is the
  call's time plus 10 seconds: what an isolate may still let through
  until then is reads and requests that write to no shard. THREAT-MODEL.md
  I63; modelled in `specs/kill-switch.spock`, and checked by the
  simulation, whose suspend is now served by another isolate half the
  time.
- Fixed: a change set approved while its proposer's suspension was
  landing could be applied after `suspend` answered `drained: true`, and
  the coordinator's recovery alarm applied an approved change set whose
  route's commit had failed even while its proposer was suspended. An
  apply now holds a ticket of the proposer's gate from its check to its
  commit, by the route and by the alarm, and one refused because the
  proposer is suspended releases the change set (`conflicted`, failure
  `client_suspended`), unless its commit was already decided, which is
  finished. THREAT-MODEL.md I45, I64; modelled in
  `specs/changeset-approval.spock`.

- Fixed: a promotion (`POST /admin/shards/<copy>/promote`, or a cluster
  restore's) whose Directory instance was reset while it ran (a deploy,
  an eviction) was never finished: nothing had set the Directory's alarm,
  so the source's slots stayed fenced, unavailable, until an operator
  sent the request again. The alarm is now set before the first step.
  Found by the simulation.
- The admin change-set routes (`GET /admin/changesets`,
  `GET /admin/changesets/<id>`, `POST /admin/changesets/<id>/approve` and
  `/reject`) answer each change set's `status`, as the data routes and
  the docs say. `state`, the name they used before, is still sent with
  the same value for one release: deprecated, read `status`.
- Fixed: a pooled coordinator started without its name (an alarm set
  before 2026-03-15, or a stub by id) refused to stage approvals and
  change sets with `invalid_request`; it now finds its pool index from its
  id.
- A deterministic simulation of the whole cluster (`test/sim/`): one seed
  drives a workload of every feature at once (key-value, transactions,
  transfers and approvals, leases, queues, change sets, undo, minted
  tokens and budgets, suspensions, search, slot moves, backups, restores
  and promotions) under injected faults (lost calls and answers, evictions
  mid-call, stale KV, delayed alarms, clock jumps, client retries), then
  checks linearizability, the ledger, fencing, claims, change sets,
  suspensions, search, backups and slot ownership. Three seeds run in
  `npm run check`, more with `npm run sim -- --seeds N --from S`, and
  `.github/workflows/sim.yml` runs 400 every night (read-only token, no
  secrets, pinned actions), or as many as asked when run by hand, and
  keeps a failing run's history. Each seed starts from an empty cluster,
  so it replays the same wherever it runs. The workload also has large
  values, keys with a time-to-live, a key schema, maintenance mode, a
  client trying everything outside its scope, a former lease holder
  writing with its old token, and late acks; the faults reach the calls
  between Durable Objects and drop an isolate's caches.
- Fixed: a shard instance started without its name (by an alarm set
  before 2026-03-15, or a stub got by id) shipped its change log and
  snapshots to R2 under its hex id, not its name, so a restore of the
  shard by name missed what that instance shipped. The shard now keeps its
  name in its synchronous storage and uses it when the runtime gives none.
  Found by the simulation.
- Fixed: a promotion run by the operator's request
  (`POST /admin/shards/<copy>/promote`, and a cluster restore's promote)
  did not hand the copy the feed settings before it served, as the
  Directory's alarm does; with search or the change push on, the promoted
  copy indexed and pushed nothing for the slots it took over until some
  later alarm, which nothing set. Found by the simulation.
- Tenant placement (`/admin/placements`, off until an operator makes
  one): a key prefix on shards of its own, `placement-<id>-shard-<n>`,
  which hold no other key's data, so a tenant's load, storage and text
  searches share no Durable Object with another's (the shards do hold
  copies of their slots' unexpired idempotency records, which name no
  key, and semantic search still uses the deployment's one Vectorize
  index). Its keys move online, one slot at a time, with the fenced steps
  of a slot move narrowed to the prefix
  (`POST /admin/placements/<id>/migrate`, abortable). A text search
  whose prefix is under a placement asks only its shards
  (THREAT-MODEL.md N14, I61). With no placement, routing, every
  request's statements and every answer are as before; the map grows by
  about a hundred bytes a placement, and making or removing one
  publishes the map at once. What clients see once a placement exists
  (and their Worker's copy of the map, kept up to five minutes, has it;
  a removal is confirmed with the Directory before any refusal):
  keys of one slot on both sides of its prefix (one hash tag, or
  two untagged keys of one slot) cannot be used together in a
  transaction, a read at one snapshot, a fenced write and its lease, a
  change set or an undo (422 `keys_not_colocated`, whose hint now says
  so); and `snapshots` names such a part of a slot `"<slot>@<id>"`.
  Promotions and cluster restores are refused while a placement holds
  keys. From the first migration on, roll back only to a release that
  has placements, unless every migration was aborted and no placement
  move remains (docs/runbook.md, "Tenant placement"). Modelled in
  `specs/placement.spock`.
- Verification of the whole project, not only of a change: a rollback
  check (`npm run rollback`, a CI job on pull requests and on `main`)
  runs the previous release on the storage the new code wrote (every
  Durable Object class, KV and R2), with its alarms, writes and a slice
  of its own tests, and the other way round; per-request cost budgets
  (`test/routes/cost-budgets.test.ts`: Durable Object RPCs, SQL
  statements, KV, R2 and Cache API calls of each main path, features off
  and on); a semguard rule, `tests-inject-time`, that keeps the wall
  clock and real waits out of tests but through `test/support/clock.ts`
  (every test moved to it, so none depends on the hour or a rate limit
  window); spock models of the kill switch's drain
  (`specs/kill-switch.spock`) and of a change set's approval against a
  suspension (`specs/changeset-approval.spock`, which shows a known gap:
  a suspension landing between an approval's check and its commit); and
  seeded property tests of the JSON Schema subset, safe patterns, the
  key, prefix, id and path validators and key order. CI's workflow is
  checked for pinned actions, time limits, a read-only token and no
  secrets.
- The rollback check is stricter and reaches further: every check of its
  workload can fail (each is broken once in its contract test, and the
  audit is held to `consistent`), a step is skipped only where the
  release running it lacks the route, and a skip in the new release
  fails it; the Durable Object RPCs the workload made are replayed
  against the other release's objects, a `mixed` phase reports which
  steps do not tolerate objects that lack a new method, and the Cache API
  entries are carried across. `--bases N` checks the last N merges, which
  a nightly workflow runs (`.github/workflows/rollback.yml`).
  THREAT-MODEL.md V4 says what it proves and what it does not.
- `POST /search` refuses a search that no index covers without asking
  every shard again: the Directory publishes the indexed prefixes to
  Workers KV, and a Worker reuses the shards' refusal for up to 30
  seconds while the record still says nothing covers it, so a newly
  indexed prefix is served within 30 seconds, however late KV is. Without
  the record (nothing ever indexed, or an older Directory) every search
  asks the shards, as before.
- `GET /kv` makes one Cache API call instead of two for a value of at
  most 1,024 characters: the cache's pointer now records the value's
  size, and such a value is sent by the shard with its version check
  instead of looked up (its reads report `x-stratadb-cache: miss`). A
  pointer from an older release, without the size, is read as before,
  and an older release reads the new pointers.
- Tests: the helpers that start a test early in a rate-limit or budget
  window run with a hook time limit that covers their wait (semguard
  `tests-inject-time` checks it, and now also catches the clock reached
  through an alias), the stopwatch crosses I/O so that it measures
  something in workerd, and a key-order failure names its seed. New
  semguard rule `code-imports-no-tests`: nothing under `src/` or
  `client/src/` imports from `test/`.
- Search for agents, opt-in per prefix: `PUT /admin/search/<prefix>`
  (`{ "text"?, "embed"? }`: the JSON fields to index, or the whole value)
  has each shard keep an FTS5 index (contentless: the text is not stored
  twice) of the values under it, built from
  what is there, then kept up from the change log by the shard's alarm
  (resumable, in bounded batches, with backoff; deletes and expiry remove
  entries; a promotion, a restore or records missing from the log
  rebuild it from the data, as does an index more than 200,000 records
  behind, so that it never holds the log back for good; a slot move's
  target indexes the slot).
  `POST /search` `{ query, prefix?, mode?, limit? }` answers `{ key,
version, score, snippet? }` best first and the index's lag for the
  keys searched: `text` (each hit scored from its own text, never from
  keys outside the token's scope), `semantic` (Workers AI embeddings in
  Vectorize, when the operator binds `AI` and `SEARCH_VECTORS`; each
  shard keeps and deletes its own vectors, removed prefixes and moved
  slots included) or `hybrid` (reciprocal rank fusion). The token's scope
  is applied before anything is asked, the vector query is filtered to
  its prefixes, and every hit is checked against the data as it is now;
  a snippet comes only from the version the index read. A read: allowed for read-only tokens and
  in maintenance, refused for a suspended client. New error code
  `search_unavailable` (409); MCP tool `search`.
- Change push, opt-in per prefix: with a queue producer bound as
  `CHANGES_QUEUE` and `PUT /admin/push/<prefix>` (`{ "values"? }`), each
  shard sends every change committed under the prefix to the queue from
  its alarm, at least once, in each slot's commit order (`slot`, `seq`),
  with the writer (`by`); values up to 32 KiB, larger ones as `{ large:
true, size }`. Never silent: a backlog past 200,000 records or 256 MiB
  while the queue refuses, or records missing from the log, become a
  `gap` message; a promotion sends `superseded` (per slot, with the
  highest discarded `seq`). Messages: `docs/push/message-schema.json`;
  a consumer that applies them exactly once in effect:
  `examples/queue-consumer/`. Modelled in `specs/push.spock`.
- Both are off until an operator sets a prefix: nothing more is done on
  the write path, no binding is called and nothing is created. Shard
  migration 32 adds the feed settings, the search index (FTS5) and the
  push's cursor and markers; Directory migration 11 the feed settings and
  which shards have them (expand only: the previous release ignores
  them; the change log keeps what is not yet indexed or pushed only while
  a feed is on). `GET /admin/search` and `GET /admin/push` show each
  shard's progress; metrics `search` and `push` (blob2 the outcome); log
  lines `search backlog` and `push backlog` when either trails the log by
  10,000 records. The Directory hands settings to shards that missed them
  after its move and promotion steps, one try of at most 5 s each. With
  `JURISDICTION` set, the bindings are not used unless
  `FEEDS_LEAVE_JURISDICTION` repeats it. THREAT-MODEL.md S15 (I55-I59);
  semguard `feed-bindings-confined`. The runbook's latency queries and
  `scripts/latency-check.mjs` leave out the `export`, `search` and `push`
  data points, which are not requests.
- Per-agent metrics: each request's Analytics Engine data point adds
  `blob9`, the kind of credential (`api-token`, `client-token`,
  `delegated-token`, `oidc`, `oauth`, `admin-token`), and `blob10`, the
  error code of an error answer (`""` otherwise), after the existing
  fields, whose positions are unchanged (a rollback writes the old eight;
  older points read the new ones as `""`). With `blob8`, the client,
  requests, error rates, budget and suspended refusals chart per agent;
  the runbook's [Per agent](docs/runbook.md#per-agent) has the queries.
  The `request` log line adds `credential` and `errorCode`. A request
  refused by the per-client rate limit now names its client (in the
  metric and the log line) instead of `""`. No key, path, token or id is
  a field (THREAT-MODEL.md G1, which now lists what metrics carry).
- `scripts/agent-conformance.mjs`: checks the agent contract against a
  local Worker (`npm run dev`; it refuses any other host) and prints PASS
  or FAIL per step: whoami, a dry run, an idempotent retry, a schema
  violation's shape, `retryable` and `hint`, MCP `tools/list`, a change
  set, a lease and its fence, a text search (on a prefix it indexes and
  removes again; text search needs no binding), the activity log. Its steps
  (`scripts/agents-local.mjs`) run in the test suite too.
- `scripts/playground.mjs`: a narrated multi-agent demo against a local
  Worker: a planner mints tokens for two workers, which claim from a
  queue, take leases and write with fences; one is fenced out, one is
  refused outside its scope, one stages a change set the operator
  approves; the operator suspends, reads the activity, undoes and
  resumes. Same guard, same test.
- Docs for agents: a "Built for AI agents" section near the top of the
  README (and so of the docs site's home page), with a diagram and a
  linked list of the features; docs/agents.md reorganised as one
  walkthrough that opens with a five-minute local quickstart, with one
  search step and the change push for consumers; llms.txt names the
  agent features, search and the change push; client/README.md has
  agent examples, search among them.
- Docs fixes: the README no longer lists full-text search as "not a
  fit"; `GET /whoami`'s `auth` can be `"oauth"` (through MCP); the
  runbook's request metrics queries and `scripts/latency-check.mjs` no
  longer count the export's data points as requests (with the feeds
  below: they leave out `transfer`, `export`, `search` and `push`).

- A kill switch for agents: `POST /admin/clients/<name>/suspend` (with an
  optional `reason`, shown only to operators and never logged) and
  `.../resume`, for an existing client (404 otherwise; deleting the
  client ends its suspension). It refuses the client's requests wherever
  they come from: the client token, an OIDC token, a minted token, an
  OAuth access token, an MCP tool call; 403 `client_suspended` (new error
  code, not retryable; for a write with an `Idempotency-Key` the message
  says an earlier attempt with the key may have landed). **Instant for a
  client with a write budget or the new policy option `exactSuspension:
true`, within about 10 s for any other**: an exact client's writes are
  admitted by its Budget object before they are routed (the call that
  already counts a write budget), `suspend` waits up to 10 s for writes
  admitted before and answers `drained`, and its writes fail closed (503
  `unavailable`) when the object is unreachable. Any other named client
  pays no call before its writes: each isolate keeps its suspension
  answer for 10 s (one lookup per client and isolate every 10 s), it
  fails open when the object is unreachable (logged `client gate
unavailable`), and `suspend` answers `effectiveBy` (when the last write
  let through has surely ended) with `drained: false`. Every answer adds
  `exact` and `effectiveBy`. Reads stop within 10 s on both paths. A
  suspended client may still release a lease, ack or release a claimed
  queue item and revoke a minted token; a change set it proposed cannot
  be approved until it is resumed (`client_suspended`). A suspension may
  stop writes only (`scope: "writes"`) and may end by itself (`until` or
  `forSeconds`, at most a year); `GET /whoami` stays open and shows
  `{ since, until, scope }` and the policy's `exactSuspension`.
  `API_TOKEN` has no gate and is not recorded. THREAT-MODEL.md S13 (I45,
  I46, I49, N13); semguard `gated-data-routes`.
- An activity log per client, in the same object: an entry per write let
  through (route name, method, status or error code, request id, the
  caller's `x-request-id`, a `logRef` of its `Idempotency-Key`, the
  minted token's or OAuth grant's id, a key count where the route says),
  never a key, path, value or account id; written after the response
  (`waitUntil`). Repeats of the newest entry without an
  `Idempotency-Key` fold into it (`count`, `lastAt`). For an exact
  client a write whose answer never arrived becomes an `unknown` entry
  after 60 s, never a made-up one; for any other the entry is sent once
  and dropped (and logged) if the object is unreachable. An approved
  change set is recorded in its proposer's log. The newest 10,000
  entries, 30 days at most. `GET /me/activity` (MCP tool `my_activity`;
  a minted token sees its own entries, an OAuth caller its grant's; MCP
  resource `stratadb://me/activity`) and
  `GET /admin/clients/<name>/activity`, which filters by `token`,
  `grant`, `route`, `outcome` (`ok`, `failed`, `unknown`) and `since`.
  Cost per write of a named client: one Durable Object call after the
  response (in `waitUntil`), plus one before it for an exact client
  (which a budgeted client already paid).
- OAuth codes, grants, access and refresh tokens move from Workers KV
  into the authorizing client's Budget object: a code is redeemed
  exactly once and a refresh token rotates exactly once even under races,
  a reuse revokes the grant and its tokens in the same step, and a
  revocation (or deleting the client, which now revokes its grants in
  the object) is seen at once by the isolate that made it and within
  10 s by every other (each keeps a token's positive answer that long).
  Codes and tokens carry the client's name
  (`sdbc_`/`sdbo_`/`sdbr_<client>_...`). `GET /admin/oauth/grants` adds
  `lastUsedAt` (to the minute), so an operator can see which connectors
  are live; without `?client=` it pages, 50 clients holding a grant per
  page (`cursor`), reading no client that holds none. THREAT-MODEL.md N12
  narrowed to the legacy records and the consent form; I47, I48. Codes
  and tokens issued before stay valid until they expire (checked in KV as
  before); a legacy refresh token's next use moves its grant. Budget
  migration 2 adds the tables (expand only). Rolling back past this
  release leaves the grants made since in the objects, where the earlier
  code does not look: their applications must connect again; suspensions
  are not enforced by the earlier code.
- Change sets: an agent stages key-value writes for a person's review
  (`POST /changesets`, Idempotency-Key required; MCP `changeset_propose`)
  and nothing is written or locked. The answer's `diff` shows per key its
  version, bounded previews of its value now and proposed, `change`
  (`created`, `updated`, `deleted`, `none`), the JSON `fields` an update
  changes, and any schema warnings. An operator lists them
  (`GET /admin/changesets[/<id>]`) and approves or rejects one with an
  optional `note` (`POST /admin/changesets/<id>/approve|reject`);
  approved, the writes are applied as ONE commit, only if every key is
  still at its staged version (otherwise `conflicted`, nothing written),
  at most once, recorded as the proposer's. Exactly one of approve,
  reject and expiry (60 seconds to 7 days, default a day) takes effect.
  The agent follows its own with `GET /changesets/<id>` (MCP
  `changeset_status`), the operator's note included. A client's new
  policy field `requireChangesets: { prefixes }` refuses direct writes
  under those prefixes (`PUT`/`DELETE /kv`, commits, undo, their MCP
  tools) with the new error `changeset_required` (403). Staging counts as
  one write against a budget; a dry run stages nothing. Kept in the
  coordinator pool (coordinator migration 10); modelled in
  `specs/changeset.spock` (THREAT-MODEL.md S14, I50-I52).
- Key schemas: JSON Schemas per key prefix, stored by the operator
  (`GET /admin/schemas`, `PUT`/`DELETE /admin/schemas/<prefix>`) in
  Workers KV and enforced on every key-value write path (`PUT /kv`, commit
  writes, change sets when staged and when approved, dry runs) before any
  shard call, by the longest matching prefix. A violation is the new
  error `schema_violation` (422) with `violations` (key, JSON Pointer,
  keyword, never the value). A hand-written subset of JSON Schema (type,
  properties, required, additionalProperties, items, enum, const, numeric
  bounds, lengths in code points, pattern, minItems/maxItems), anything
  else refused when stored; patterns run on a linear-time NFA, so no
  schema can stall a write. Large values are checked up to 1 MiB. A
  schema can be tried first in warn mode (`?mode=warn`): violations are
  written and reported (`schemaWarnings`, `X-Stratadb-Schema-Warnings`).
  Agents read the schemas that apply to their keys, with a plain-language
  `summary`, at `GET /schemas` (MCP `schema_get`, resource
  `stratadb://schema/{prefix}`). Undo is exempt (THREAT-MODEL.md S14,
  I53-I54).

- OAuth 2.1 for the MCP server, so hosted agents (claude.ai custom
  connectors, other MCP clients) can connect to `/mcp` without being handed
  a token. Off by default: the runtime configuration's new `oauthEnabled`
  turns it on. Protected resource and authorization server metadata
  (RFC 9728, RFC 8414), dynamic client registration (RFC 7591, public
  clients, https or loopback redirect URIs), the authorization code flow
  with PKCE `S256` required, a script-free consent page where a person
  types a stratadb client token (or `API_TOKEN`) and may narrow it
  (read-only, ledger level, key prefixes), rotating refresh tokens with
  reuse detection, and revocation (RFC 7009). An access token acts as the
  authorizing client on `/mcp` only, for that origin (RFC 8707); `whoami`
  says `auth: "oauth"`. The client's policy applies as it stands at each
  request (approvals, budgets, attribution); an OAuth caller never mints
  child tokens, and a minted token cannot authorize one. Codes and tokens are stored only as SHA-256
  digests in KV. Deleting a client revokes its grants;
  `GET /admin/oauth/grants` and `DELETE /admin/oauth/grants/<client>[/<id>]`
  list and revoke them. A `401` from `/mcp` names the metadata in
  `WWW-Authenticate` while it is on. The seven OAuth paths are the one new
  exception to authenticating before routing (THREAT-MODEL.md S12,
  I40-I44), rate limited per address first; semguard
  `authenticated-routes` allows exactly them.
- The MCP server offers resources (`stratadb://whoami`,
  `stratadb://kv/{key}`, `stratadb://kv-list/{prefix}`,
  `stratadb://ledger/accounts/{account_id}[/entries]`), read through the
  data routes like a tool call, and three prompts (`safe_write`,
  `reconcile_ledger`, `work_queue`). No resource subscriptions: the server
  keeps no session; `kv_changes` follows changes.
- Guard rails for AI agents, set by the operator on a client as its
  `policy` (`POST /admin/clients`; a client without one is unchanged).
  **Approvals**: a transfer over `approval.transferOverMinor` (out of the
  accounts under `approval.accounts`) is proposed to its coordinator,
  which holds both legs and waits: it answers 202 `pending_approval` with
  an `approvalId`. `GET /admin/approvals` lists them;
  `POST /admin/approvals/<id>/approve` commits one exactly once,
  `.../reject` releases its holds; one undecided for `ttlSeconds` (a day
  by default) expires. A rejected or expired transfer's retries answer
  409 `approval_refused`. `GET /ledger/transfers/<id>` (MCP
  `transfer_status`) says where a coordinated transfer stands.
  **Budgets**: `budget.transferMinorPerDay` and `budget.writesPerHour`,
  counted per UTC day and hour in a new Durable Object class, `Budget`
  (binding `BUDGET`, a new `exports` entry: this deploy cannot be rolled
  back across), refused with 429 `budget_exceeded` and `Retry-After`
  until the window resets, failing closed (503) when the counter cannot
  be reached. **Minted tokens**: with `delegation: true`, a client mints
  short-lived (at most a day), narrower tokens for sub-agents
  (`POST /tokens`, `GET /tokens`, `DELETE /tokens/<id>`; MCP `token_mint`,
  `token_list`, `token_revoke`), which cannot mint in turn and end with
  their client. `GET /whoami` shows the policy, what is left of each
  budget, and a minted token's parent and expiry. Coordinator migration
  9 adds the approval columns (expand only). THREAT-MODEL.md S11
  (I32 to I34), `specs/approval.spock`, semguard
  `approvals-decided-by-operators`. Decide pending approvals before
  rolling back past this release (docs/runbook.md). A dry run of a transfer the policy would hold answers
  `outcome: "would_pend_approval"`, proposing nothing; dry runs spend no
  budget; lease, queue and undo writes count as writes.
- Dry runs: every write (`PUT` and `DELETE /kv/<key>`, `POST
/transactions/commit`, `PUT /ledger/accounts/<id>`, `POST
/ledger/transfers`, `POST /kv-undo`) takes `X-Stratadb-Dry-Run: true`,
  and then runs every check the write would and answers 200 with
  `dryRun: true` and the `outcome` it would have (or the write's own
  error), writing nothing. The Shard's new `dryRun*` RPCs run the write's
  own code in a transaction they roll back (`rehearse`,
  `src/shard/base.ts`); a dry run uploads no R2 object and calls no
  coordinator (a commit across slots and a transfer across shards are
  checked on each shard). A read-only client and read-only mode may
  dry-run; the header on a route without a dry run, or a value other than
  `true`/`false`, answers 400. MCP write tools take `dry_run`. A new
  semguard rule, `dry-runs-write-nothing`, checks that every `dryRun*`
  method rehearses and writes nothing. THREAT-MODEL.md I27.
- Attribution: every change records the client whose token made it.
  Shard migration 30 adds nullable `written_by` to key-value versions,
  prepared parts, holds and ledger entries and `created_by` to accounts
  (and recreates their change-log triggers); coordinator migration 8 adds
  it to transfer records. It is shown as `by` in the change feed and in
  ledger entries, `createdBy` on accounts, and `written_by` /
  `created_by` in export stream records (docs/export: add the columns to
  an existing sink's schema). `GET /kv-changes?by=<client>` follows one
  client's changes; `kv_changes` takes `by`. An operator's restore of keys
  is recorded as `admin`. Rows from before, and from old code during a
  rollout, read null. THREAT-MODEL.md I28.
- `POST /kv-undo` puts keys (a prefix's changes since a feed cursor,
  optionally only one client's, or listed keys) back as they were at the
  cursor, as one conditional commit that never overwrites a later write:
  409 `transaction_conflict` lists the keys that changed (`changed`).
  Keys created since are deleted, deleted keys come back, large values
  are restored as copies of their R2 objects. At most 16 keys (400 with
  `changedKeys` beyond), within the five minutes of history
  (`cursor_expired` past them); ledger entries are never undone. It needs
  an `Idempotency-Key`, respects scope and read-only, and takes a dry
  run. MCP tool `kv_undo`. Not a new protocol: no spock model. THREAT-MODEL.md I29.
- Error bodies may carry fields of their own beside the standard ones
  (an undo's `changed`, `changedKeys`, `unrestorableKeys`, `largeKeys`).
- Leases with fencing tokens, for agents (or any clients) that must not
  act at once: `GET /leases/<name>`, `POST /leases/<name>/acquire`,
  `/renew` and `/release` (MCP `lease_acquire`, `lease_renew`,
  `lease_release`, `lease_get`). Each grant gets a token from the slot's
  commit sequence, so tokens only grow, through expiries, slot moves,
  restores and promotions (a promotion also ends the leases of the slots
  it takes over). A key-value `PUT` or `DELETE`, or a commit of one slot,
  sent with `X-Stratadb-Fence: <name>=<token>` (MCP `fence`) is applied
  only while that token holds the lease, checked in the write's
  transaction (a dry run of it checks the fence the same way); otherwise
  `409 lease_lost`. The lease and queue routes have no dry run: the
  header is refused there with 400. New error codes `lease_held`
  and `lease_lost`; `keys_not_colocated` also answers a fence whose lease
  is in another slot than the write.
- Work queues: `POST /queues/<name>/items` (enqueue, with a delay, a
  number of attempts and an `Idempotency-Key` for exactly-once),
  `/claim` (visibility timeout, up to 32 items, oldest first by
  sequence), `/items/<id>/ack`, `/release` and `/extend` with the claim's
  token, `GET /queues/<name>` (counts), and dead items after the last
  attempt (`GET .../dead`, `POST .../dead/<id>/requeue`,
  `DELETE .../dead/<id>`); MCP `queue_enqueue`, `queue_claim`,
  `queue_ack`, `queue_release`, `queue_extend`, `queue_stats`,
  `queue_dead`. An ack after the claim lapsed answers `409 claim_lost`; a
  full queue (10,000 items) `409 queue_full`. Queues live in their name's
  slot: they move, back up and restore with it.
- Shard migration 31 adds the `leases` and `queue_items` tables (logged
  for backups, tracked for slot moves). Older code ignores them: after a
  rollback the routes are gone, and a slot it moves leaves its leases and
  queue items behind (unserved) on the source.
- `specs/lease.spock` and `specs/queue.spock` model leases and queue
  delivery; THREAT-MODEL.md has I30 and I31 (S10).

- semguard's `no-await-in-transactionSync` saw only promise-returning
  methods declared in the file of the transaction: since the Shard and the
  Directory became class chains, `void this.scheduleAlarm()` in a
  transaction in another file of the chain was not caught. semguard reads
  a file's syntax one file at a time, so the rule now also catches a call
  of a `this` method on its `inherited_async` list, and a new rule,
  `inherited-async-listed-typed`, which reads the project's types, keeps
  that list complete (the fixture check keeps the two copies equal). The
  rule also takes as a transaction callback one passed to the Shard's
  `write` and to the `transaction` and `commit` parameters of
  `restoreFromBackup` and `exportBatch`, and `write` refuses a
  promise-returning callback in its type (`Sync`, `src/shard/base.ts`).
- semguard's `idempotent-retries` did not know the stubs made by
  `shardStub`, `directoryStub` and `coordinatorStub`
  (`src/cluster/residency.ts`), where every stub now comes from; it does,
  and every method the code retries on one is on its idempotent list.
- semguard's `server-timing-api-token-only` missed the header named as an
  object literal's key (`{ headers: { "Server-Timing": ... } }`); it
  catches it now.
- A file semguard cannot parse was read as one with no syntax, so
  `scripts/semguard.sh check` reported no violation in it. The new rule
  `files-parse` makes a parse error a violation of its own.
- CONTRIBUTING.md says that the semguard baseline names a finding by the
  position of its expression, so a new finding can take a removed one's
  entry.
- A restored copy promoted 32 days or more after its source replaced the
  state it held could serve 500s ("a large value's bytes are missing"): live
  shards delete a large value's R2 object 32 days after replacing it
  without asking an inert copy, and the 30-day check ran only at the
  restore. A copy now records when its source replaced the state it holds
  (`restoredReplacedAt` in its backup status; `replacedAt` in a restore's
  answer), and promotion is refused (409 `promotion_refused`) once that is
  30 days old, by the Directory before planning and by the copy, a day
  later, before it takes over; a copy restored by an earlier version (no
  time recorded) is refused too: restore it again. Shard migration 28 adds
  the column. The runbook says to promote promptly.
- The export to Basin fell behind a busy shard (a run sent half of what it
  shipped), and the backlog cap then skipped records of a stream that had
  taken every send. A run now exports up to twice what it ships, in
  records and bytes (`EXPORT_RECORDS_PER_ALARM`, 64 batches at most), and
  the alarm comes back at once while records remain; the cap applies only
  while sends fail, and also at 256 MiB of records
  (`EXPORT_BACKLOG_MAX_BYTES`), so large values cannot let the records
  kept for a broken stream grow to gigabytes. `specs/export-log.spock`
  models the cap's new condition (`cap_when_healthy` is the old one).
- After a promotion the export stream held the source's discarded history
  beside the copy's new one, under the same natural keys (ledger versions
  carry on from the restore point). The source now sends a `superseded`
  marker when it gives up a slot (`source`, `copy`, `restored_lsn`, `slot`,
  null for every slot in a cluster promotion): a consumer drops the
  source's records of that slot with `restored_lsn < lsn <=` the marker's
  `lsn`, then dedupes by natural key as before. The copy sends a
  `promoted` marker when it takes over. docs/deploying.md has the query;
  docs/export/pipeline.sql routes the markers to a fourth table and
  stream-schema.json gains their fields (`promotion`, `source`, `copy`,
  `restored_lsn`): recreate the stream from it to keep them. Shard
  migration 29 adds `export_markers`. And what a cluster restore's settling
  changed on the copies (holds and parts committed at the cut), never
  exported before, is now exported by each copy when it is promoted;
  `flushLog` ships nothing from an inert copy.
- A cluster restore read every source's log at once while closing the cut
  (up to 64 segments of 4 MiB in the Worker's memory); it reads eight at a
  time (`LOG_MARK_READ_CONCURRENCY`).
- Every error body carries `retryable` and `hint` beside `error`,
  `reason` and `requestId` (additive): `retryable` is true only when the
  same request, sent again (a write with the same `Idempotency-Key`),
  can succeed; `hint` is one sentence on what to do next. Both are fixed
  per code in `ERROR_GUIDANCE` (src/worker/http.ts), typed over every
  code, so they never quote a request; docs/api.md "Errors" lists them.
- `GET /whoami` answers what the calling token may do: its client name,
  the kind of credential (`api-token`, `client-token`, `oidc`), its
  scope, the request limits (read from where they are defined) and
  whether the deployment is read-only. A data route: authenticated (the
  admin token answers 401) and rate limited like the others.
- A client's scope takes `readOnly: true`: such a client (and a Worker
  bound to it by OIDC) may only read, and every other request is refused
  403 `forbidden` before it is routed (`refuseWritesWhenReadOnly`; for an MCP tool, before its request is routed). A
  record without the flag is read-write. Rolling back past this change
  makes read-only clients read-write: delete them first.

- `POST /mcp`: a Model Context Protocol server (Streamable HTTP, JSON
  responses, stateless; protocol 2025-11-25, and 2025-06-18), so an AI
  agent can use a deployment with its existing data token. Its tools
  (`kv_get`, `kv_put`, `kv_delete`, `kv_list`, `kv_batch_get`,
  `kv_changes`, `transaction_read`, `transaction_commit`,
  `ledger_create_account`, `ledger_get_account`, `ledger_list_entries`,
  `ledger_transfer`, `whoami`) are requests for the data routes answered
  in-process, after the same guards, scope checks and read-only gate;
  writes return the idempotency key they used. The data routing moved
  from `src/index.ts` to `src/routes/data.ts` (`handleData`), and a new
  semguard rule, `mcp-reaches-data-routes-only`, holds that MCP reaches
  the data only through it. See docs/api.md, "MCP".
- For AI agents and tools: `docs/openapi.json`, an OpenAPI 3.1 document of
  every data route (`/admin` left out), with a shared `Error` schema; a
  test (`test/repo/openapi.test.ts`) checks it against docs/api.md (the
  same routes and methods), `ERROR_CODES`, `routeNameOf`, the `/whoami`
  limits and the Worker (each operation reaches a route). A new agent
  guide, `docs/agents.md`: connecting over MCP or HTTP, scoping and
  read-only clients, idempotent writes and retries, consistent reads,
  and what to do to cut an agent off. The docs site also publishes each
  page's Markdown (`api.md` beside `api.html`), `openapi.json`, an
  `llms.txt` index made from its pages and `llms-full.txt` (the agent
  guide and the API reference), and checks their links. docs/api.md
  now documents `GET /`, the body of `PUT /ledger/accounts/<id>`, the
  shapes of an account, its entries and a transfer, the characters of
  ids and `Idempotency-Key`s, and that a replayed `DELETE` answers 204
  without `Idempotent-Replayed`.
- semguard's `domain-errors-not-thrown-over-rpc` missed a `throw` without
  braces (`if (x) throw ...`): semguard records a statement only inside a
  block, and the rule matched statements. It now matches the syntax node,
  as `export-errors-logged-by-name` now does for a re-thrown error; the
  fixture has an example of each.
- The source and the tests are grouped by component instead of flat:
  `src/` has `core/`, `slots/`, `cluster/`, `ledger/`, `kv/`, `backup/`,
  `coordinator/`, `shard/`, `directory/`, `worker/`, `operator/` and
  `routes/` (`routes-kv.ts` is now `routes/kv.ts`, `slots.ts`
  `slots/ownership.ts`, `kv-txn.ts` `kv/txn.ts`, `kv-coordinator.ts`
  `coordinator/kv-commits.ts`), with no import cycle between folders;
  `test/` mirrors it, with its helpers in `test/support/`. The Worker's
  entry stays `src/index.ts`. No behaviour changed; the semguard rules,
  their fixture and baseline follow the new paths.
- The Shard's code is split by area into a chain of classes, one file each
  in `src/shard/` (`base.ts`, `data-rpcs.ts`, `slot-rpcs.ts`,
  `backup-rpcs.ts`, `promotion-rpcs.ts`, ending in `Shard` in `shard.ts`),
  and its migrations moved to `schema.ts`; the Directory's likewise, in
  `src/directory/` (`store.ts`, `moves.ts`, `promotions.ts`, ending in
  `Directory` in `directory.ts`). Their RPC surfaces are unchanged: the
  same methods, served from the same classes. With the client tests now
  importing `@wonbyte/stratadb-client` by name, semguard reports no
  warning outside its baseline.
- semguard's warnings are down from 222 to 6. Casts became checks: a
  change log row that is not an array of column values is now an error, not
  a value taken on trust. A cluster restore's read-only gathers (slot lists,
  restored holds and key-value parts, log marks) run in parallel, one call
  per copy, and `listSnapshots` reads manifests eight at a time. Each loop
  that has to stay sequential says why in a `// semguard:` comment. Tests no
  longer sleep: they wait for a waiting reader or the clock instead. The 6
  left are structural (the Shard and Directory classes, shard.ts's length,
  flat `src/` and `test/`) and the client tests' import of the client's
  source; the baseline lost 8 entries that matched nothing.
- The Durable Object bindings in `cloudflare.config.ts` named their Worker
  as `"stratadb"`, so a second deployment that changed only `name` (as
  docs/deploying.md says) bound the first one's Shard, Directory and
  Coordinator and read and wrote its data. The name is now one constant,
  `NAME`, used for `name`, `DEPLOYMENT` and the three bindings;
  `test/repo-config.test.ts` and `npm run setup` fail if a binding names
  another Worker. **For operators:** change `NAME`, not `worker.name`.
- On the upgrade of a busy deployment with no data residency record and no
  `JURISDICTION`, every isolate wrote the first record at once and KV
  refused most of the writes, each answered 503 `unavailable`. Such a
  request is now served, and the record written again 30 seconds later;
  with a jurisdiction configured a failed first write still refuses
  (`specs/residency-record.spock`, models `fixed_failed_write` and
  `failed_write_served_anywhere`).
- An object outside the configured jurisdiction, or with `JURISDICTION`
  invalid, held its alarm for an hour, so a mistaken deploy reverted at
  once stalled transfers, moves and backups for up to an hour. It now
  looks again every minute while the setting is invalid and for its
  first 15 minutes outside, then every hour.
- An object no longer relies on `ctx.id.jurisdiction` alone to know where
  it is: without it, it compares its id with the one its name has in the
  configured jurisdiction, so an object in that jurisdiction whose id
  does not carry it is not held forever. One that knows neither is not
  held, and logs `object jurisdiction unknown: alarm not held`.
- `test/repo-config.test.ts` also checks that no streaming Tail Worker
  (`experimental.streamingTailConsumers`) receives invocations
  (THREAT-MODEL.md, G1).

- The export to Basin exports each version once, by the shard that
  committed it. A slot moved onto a shard is no longer exported again
  there: each import transaction records its LSN range (shard migration
  27, a new table `export_imports`, expand-only; code from before it
  ignores it), which the export passes over without sending and which
  never counts towards the 200,000-record backlog cap, so a large move can
  no longer make the cap skip ordinary commits made during it. A version
  being marked superseded is no longer exported a second time.
- The export's backlog and pending counts come from the cursors
  (`shipped_lsn - exported_lsn`, less import ranges; `currentLsn -
exportedLsn`) instead of counting the change log on every alarm run, and
  the alarm tests for pending records with one indexed row.
  `exportPendingRecords` in the backup status is the records the export
  has still to send or pass over.
- docs/deploying.md "Export to Basin" and docs/export/pipeline.sql: the
  example queries deduplicate on the natural key alone (`(key, seq)`,
  `(account_id, version)`), taking `min(committed_at)` or `written_at`,
  since copies of a row exported by earlier servers carry a different
  `at`; `at` is described as when the shard logged the change.
- Two new spock models: `specs/export-log.spock` (the change log shared by
  R2 shipping, the export stream and trimming) and
  `specs/residency-record.spock` (the data residency record in KV). The
  latter shows that changing `JURISDICTION` within about a minute of a
  fresh deployment's first request, or before its first request while the
  first version still serves, can create data in two jurisdictions; the
  documented rule (choose it before the first deploy) is what rules it out.
  No code changed.
- Deploys use Cloudflare's `cf` CLI (`cf` 1.1.0, pinned; open beta).
  `wrangler.jsonc` is replaced by `cloudflare.config.ts` (the same
  bindings, names and settings; a test checks the logging settings
  there), and `worker-configuration.d.ts` by `.cloudflare/types/index.d.ts`,
  generated by `cf workers types` (`npm run types`, and the first step of
  `npm run check`) and not committed. `npm run dev` runs `cf dev`, and
  `npm run setup` checks `cf auth whoami`. **For operators:**
  - Deploy with `npx cf deploy --durable-objects-code-update-mode deferred
--durable-objects-code-update-max-delay 300` (docs/runbook.md,
    "Deploying"). The code update strategy is a deploy option under
    `cf`, not part of the configuration, so those flags must be on every
    deploy.
  - Never run a plain `wrangler deploy` in this repository: Wrangler
    no longer finds a configuration here.
  - Wrangler stays installed for what `cf` does not cover or does less
    safely: `wrangler secret put|delete` (which prompts for the value),
    `wrangler tail` and `wrangler rollback`. Pass `--name stratadb` (or
    your Worker's name), since Wrangler does not read
    `cloudflare.config.ts`.
  - There is no Deploy to Cloudflare button any more: it and Workers
    Builds read only a Wrangler configuration. A copy deployed by Workers
    Builds must set its deploy command to the `cf deploy` line above;
    until then its builds fail and deploy nothing.
  - Node.js 22.23 or newer is needed (`cf` supports 22.23+, 24.22+ and
    26.12+); CI's oldest-node job runs 22.23.
  - `npm run setup` refuses to go on while `API_TOKEN` or `ADMIN_TOKEN`
    is set in the shell, because `cf deploy --secrets-file` lets the
    environment override the file.
- Checks: three semguard rules for the export. `export-sink-confined`:
  only `Shard.exportBinding` reads the `EXPORT` binding, only
  `exportBatch` calls its `send`, and only `Shard.exportChanges` calls
  `exportBatch`. `export-errors-logged-by-name`: a failed export is
  logged with `errorNameFields`, never `errorFields`.
  `export-cursor-writers`: only `src/export.ts` writes `export_state`. A
  test checks that a promoted copy's export starts at its current LSN.
  No module cycles are left in `src/`: the `JURISDICTION` parsing moved
  to a leaf `src/jurisdiction.ts`, `DIRECTORY_NAME` to `src/shard-map.ts`,
  `MAX_BATCH_KEYS` to `src/validation.ts`, and `src/residency.ts` and
  `src/router.ts` type stubs through the env instead of importing the
  objects' modules (no change in behaviour). The semguard baseline drops
  the entries that no longer match anything.
- Export to Basin (opt-in): with a pipeline binding named `EXPORT`
  (commented out in `cloudflare.config.ts`), every shard streams its committed
  key-value versions, account balances and ledger entries to a Basin
  Pipelines stream, at least once, with a natural key on every record for
  dropping duplicates (`src/export.ts`; docs/deploying.md, "Export to
  Basin", with a stream schema and pipeline SQL in `docs/export/`). The
  export has its own cursor in the change log (shard migration 26, a new
  `export_state` table), so the log is truncated only once both R2 and the
  stream have a record; a failed send backs off, and a backlog the stream
  does not take is capped at 200,000 records and then skipped (the range
  logged; R2 still has it). The backup status reports `exportActive`,
  `exportedLsn` and `exportPendingRecords`, and Analytics Engine gets an
  `export` data point per batch. Off by default, with no change without
  the binding. `readUnshipped` and `unshippedCount` now count only records
  above `shipped_lsn`, since shipped records can stay in the log for the
  export. With a `JURISDICTION` set the export is refused unless
  `EXPORT_LEAVES_JURISDICTION` repeats it (Pipelines makes no residency
  promise).
- Data residency (opt-in): set `env.JURISDICTION` in `cloudflare.config.ts`
  to `eu`, `us` or `fedramp` to create every Shard, Directory and
  Coordinator in that jurisdiction (`src/residency.ts`), and give the
  bucket the same `jurisdiction`. Empty, the default, changes nothing. The read cache is
  off while a jurisdiction is set. The jurisdiction a deployment first
  runs with is recorded in CONFIG (`residency`), and while the configured
  one differs (or is invalid) every request but `/health` answers 503
  with the new error code `misconfigured`; objects of the earlier
  jurisdiction hold their alarms. `/health` reports `jurisdiction`, and
  answers 503 `"status": "misconfigured"` when the setting is invalid.
  New semguard rules `objects-in-jurisdiction` and
  `objects-in-jurisdiction-typed`: no namespace method is called outside
  `src/residency.ts`. docs/deploying.md, "Data residency"; THREAT-MODEL.md,
  G10 and N7.
- Durable Objects and deploys:
  - Every deploy sets the Durable Object code update mode to
    `deferred` with a maximum delay of 300 seconds (Cloudflare's
    default, now written out in the runbook's deploy command and checked
    by test/repo-config.test.ts): a busy
    object finishes on the old code for up to five minutes after a
    deploy. The runbook's "Deploying" says what that means for
    rebalancing and promotions, and how to deploy an urgent fix with
    `--durable-objects-code-update-mode immediate`.
  - test/eviction.test.ts evicts objects where they hold state in
    memory (a shard's alarm note and trash back-off, a failed restore, a
    multi-slot transaction after its decision, a promotion between its
    steps) and checks that each finishes from storage alone. No bug
    found.
  - Discarding a restored copy no longer calls `deleteAlarm` before
    `deleteAll`, which deletes the alarm too at our compatibility date;
    a test checks that no alarm is left.
  - The runbook covers the dashboard's per-instance log filter
    (`$workers.durableObjectId`, with traces kept off), the Memory Usage
    chart and the Durable Object namespaces' Deployments tab.
- **Change feed.** `GET /kv-changes?prefix=<p>&cursor=<c>` answers the
  changes committed under a prefix (puts, deletes, transaction writes) in
  commit order, a page at a time, with an opaque cursor that resumes after
  them, across slot moves too; `wait=<seconds>` (up to 25) long-polls.
  History past the five minutes kept answers the new error code
  `cursor_expired` (410), never a silent gap. A new shard RPC,
  `kvChanges`, and shard migration 25 (an index of versions by slot and
  sequence). Collection now raises a slot's snapshot floor to the
  sequence of a current version it deletes (a tombstone, an expired
  value) too, so a key's only version, expired and collected, makes older
  cursors and snapshots expire instead of vanishing from the feed. Modelled
  in `specs/change-feed.spock`.

- Fixes from a third review:
  - A shard whose large-value trash is due no longer wakes about once a
    second while slots move (or while a check keeps failing), each time
    asking the Directory for its status: it waits 15 seconds, doubling
    up to 10 minutes, before trying the trash again.
  - OIDC: a subject binding records its client's `createdAt`, and
    `PUT /admin/oidc` refuses a binding to a client that does not exist.
    Deleting a client now revokes its Worker for good: a client created
    again under the name is not bound by the old binding.
  - semguard `scoped-data-routes` also counts a call on the `BACKUPS`
    bucket itself, `discardBlob` and `ownedBucket` as reaching R2.
  - The runbook and API reference say that unpinned-key warnings are
    logged at most once a minute per isolate.

- Fixes from a review:
  - The expiry alarm no longer fires about once a second during a slot
    move: the next sweep is worked out from owned slots only, as the sweep
    itself is.
  - `POST /transactions/read` takes 64 keys of the longest length even
    when JSON escapes them (up to 197,057 bytes; it refused them at
    64 KiB). docs/api.md gives `POST /batch/get`'s real limit (307,757
    bytes); the client still keeps batches under 128 KiB, for older
    servers.
  - OIDC: the warning of a token signed by a key that is not pinned is
    logged at most once a minute per isolate (anyone can send such a
    token), and a settings read that started before a change no longer
    caches the old settings for 30 seconds.
  - semguard `kv-writers`, `r2-writers` and `cache-namespace` also find a
    write method taken as a value (`.bind`, `.call`, `Reflect.apply`),
    which a type-resolved call does not see.
  - The runbook no longer calls `readOnly` a way to stop writes: a new
    isolate that cannot read KV uses the defaults, with it off.

- Workers OIDC tokens (prototype): a Worker with an `oidc_tokens` binding
  can send its `getToken()` JWT instead of a client token, and is the
  client an operator bound its `worker:<WORKER_ID>` subject to.
  stratadb checks ES256 against keys the operator pins
  (`GET`/`PUT`/`DELETE /admin/oidc`; it fetches none), the issuer,
  audience, lifetime and exact subject. `scripts/oidc-keys.mjs` builds
  the settings from Cloudflare's published keys. Off until settings are
  stored; client tokens work as before.

- Checks: semguard 0.11 (`scripts/tool.sh`, checksums from the release).
  Three new rules use its type facts (`ts:method_target`, from
  scip-typescript, now a pinned devDependency): `kv-writers-typed`,
  `r2-writers-typed` and `cache-namespace-typed` find a KV, R2 or Cache
  write by the method it resolves to, so a binding renamed, destructured
  or passed on is found as well as one named `CONFIG`, `BACKUPS` or
  `caches`. The fixture has examples of each and a tsconfig for the index.

- Checks: three new spock specs, each with a model of the code and one of
  the bug PR #43 fixed (expected to fail). `move-alarm`: the Directory's
  alarm with a move that fails for good still finishes every other move.
  `holds-paging`: holds copied across a rollback in the middle of a move
  all reach the target, with `oversized_account` recording the known
  limit (an account with more holds than a page). `gc-batch`: collecting
  a batch at a time never brings a deleted value back, in the new order
  and the old one. Spock stays at 0.18.0, still its latest release.

- Review fixes (each with a test that fails without it):
  - Key-value: `If-None-Match` follows RFC 9110 (weak validators, lists,
    `*`); `HEAD` on a large value reads only the object's size; an upload
    is discarded after a refused write only when no attempt's outcome is
    unknown. A large-value write recorded before this release still
    replays its idempotency key.
  - Shard migration 24 adds four indexes (no data change) so garbage
    collection and lock scans no longer read whole tables; collection
    still takes a key's versions oldest first.
  - Ledger audits sum balances and entries exactly past SQLite's 64-bit
    `SUM`, and count only the slots a shard answers for.
  - Backups: a malformed or short snapshot part or log segment fails a
    restore with `backup_incomplete`, not `internal`; old snapshot
    manifests are deleted before their parts.
  - Audits: the cluster-wide transfer pairing reports `truncated` only when
    legs were left unread. A cluster restore's key-value pairing check
    skips commit records old enough that a later write may have collected
    a peer's record, so such a record no longer blocks a promotion.
  - Slot moves: one move that keeps failing no longer holds up the
    Directory's other moves (each move backs off on its own), and an abort
    whose target refuses keeps the source frozen, as before, instead of
    giving up after 30 refusals. Holds still travel a whole account to a
    page, as older code reads the cursor, unless one account fills a page.
  - Metrics: `routeNameOf` names only the paths the router serves;
    traceparent headers with an all-zero parent id are ignored.

- Deploy: a Deploy to Cloudflare button (README, docs/deploying.md). Its
  form describes both secrets (`package.json` `cloudflare.bindings`). The
  Worker refuses every request (503, `authentication is misconfigured`)
  while a token is one of the public example values of
  `.dev.vars.example`, except on a loopback address, so a deployment never
  runs with a token anyone can read. The tests set their own tokens over a
  local `.dev.vars`. `client.yml` publishes only from this repository, not
  from a copy.
- Setup: `npm run dev` creates `.dev.vars` from `.dev.vars.example` when
  it is missing, so a fresh clone runs with `npm ci` and `npm run dev`.
  `npm run setup` prepares a first deploy: it checks Node.js, the names in
  `wrangler.jsonc` and Wrangler's login, writes two new tokens to a
  secrets file only you can read, and prints the deploy command. It
  deploys nothing and prints no token.
- Development: Node.js 22.19 or newer (was 22.12), which wrangler 4.173
  and `@cloudflare/vitest-plugin` 1.11 need; CI's oldest-node job runs on
  22.19. Dev dependencies bumped: wrangler 4.173.1,
  `@cloudflare/vitest-plugin` 1.11.3, marked 18.4.1, prettier 3.10.2, and
  `actions/setup-node` 7.2.0. The Worker and the client are unaffected.
- Checks: spock 0.18.0 (was 0.17.0), pinned by SHA-256 in `scripts/tool.sh`.
  Its new `spock lint` found actions and branches no model reached; the
  specs now reach them or say why they can't happen. `transfer.spock`'s
  `whole` held only for two accounts: it now checks each entry against its
  counterparty's, and a new model, `rewound_other_accounts`, rewinds a
  shard with the id reused for another account (the forgotten path's
  counterparty check). New models: `ttl-gc` `three_writes` (a version
  superseded twice), `kv-idempotency` `part_check_keeps_writes`
  (commitKvPart's fingerprint check on its own), `promotion`
  `reread_only` (two Directory runs, each re-reading the row) and
  `transfer` `refused_payer` (a leg refused for lack of funds);
  `transfer-paths` lets late prepares and commits arrive in any phase.
- Repository: `.npmrc` sets `ignore-scripts=true`, so no dependency's
  install script runs on `npm ci` or `npm install`, in CI or locally.
  `package.json`'s `allowScripts` is gone: npm never enforced it (npm 10
  ignores it, npm 11 only warns), so every install ran esbuild's and
  workerd's scripts, which neither needs (found by the security audit).
- Backups: the first deployment to write to the backup bucket claims it
  (`stratadb/deployment`, holding its `DEPLOYMENT`). Another deployment
  given the same bucket writes and deletes nothing there (backups, large
  values, pruning, the orphan sweep's deletes), so it can neither
  overwrite the first one's backups nor sweep its large values. An
  existing deployment claims its bucket on its next write. The deploy
  docs and `wrangler.jsonc` no longer say a renamed Worker gets its own
  bucket (raised by the security audit).
- Cluster restore: a commit record counts for a multi-slot key-value
  transaction only when it has the transaction's fingerprint, both when
  settling prepared parts and when deciding how far to advance a copy
  (where it must also be in the part's slot), and a match decides only
  that transaction, not every part under its id. Before, a single-key
  write or another transaction that used the same idempotency key could
  make restore commit a part, or stop it advancing a copy that missed
  one, leaving a transaction with only some of its writes (found by the
  security audit).
- Authentication: a malformed token is refused without looking up any
  client record. Before, it looked up the default name's record without
  the throttle's count, so an address over its limit could still cost KV
  reads (found by the security audit).
- Client scopes: a scope that leaves out `ledger` now gives ledger
  `"none"`, not `"write"` on every account, so a client limited to key
  prefixes cannot open accounts or move money. Clients created before
  keep the scope stored with them. A client created with no scope at all
  still has ledger `"write"` (found by the security audit).
- Rate limits: failed authentications from an IPv6 address count against
  its /48 network, so rotating addresses (or /64s) within one
  subscriber's block no longer gets past the token-guessing throttle (found by the security
  audit).
- Publishing: the client's publish job no longer restores the npm cache,
  which ci.yml's jobs write after running install scripts; it holds
  `id-token`. A test fails if a job holding `id-token` restores a cache
  (raised by the security audit).
- Auth: the check that data and admin tokens differ shares only its
  answer between requests, never a promise of one, so a request cannot
  hang on a comparison started by a request that was cancelled (raised
  by the security audit).
- Docs site: the build no longer rewrites links over the whole rendered
  body after sanitising, which could match `src=` inside an alt or title
  value and pull the text after a tag into it as attributes. `srcset` is
  rewritten tag by tag like `href` and `src`. Text that marked passes
  through raw after an inline `<kbd>` or `<code>` is escaped, so markup
  such as `<script/src=...>` there no longer bypasses the sanitiser. Every
  page's final body is checked against the allowed tags and attributes
  before it is written (both found by the security audit).
- Tools: semguard 0.10 and spock 0.17 (`scripts/tool.sh`). The specs
  are migrated with `spock fmt`, and `npm run spock` now also fails on a
  spec that `spock fmt --check` would change. semguard 0.10's rule packs
  add warnings, taken into the baseline; they fail nothing.
- Security rules: new `data-routes-call-allowed-rpcs` (the data routes
  call only the Shard's data RPCs, and only `run`/`runKv` on a
  coordinator). Closed bypasses found in review: `log-fields-flat` and
  `no-logged-secrets` find log calls by what they name and forbid
  importing src/log.ts's functions renamed; `log-fields-flat` takes a
  service record's identifier members only, an UPPER_CASE name as a
  constant only when it is one, no `let` or `any`-typed value, and
  `errorFields` of caught errors only; `client-errors-quote-no-input`
  follows aliases, casts, `+`, computed members, `join`, destructuring
  and `.catch` callbacks; `client-requests-no-redirect` wants `redirect:
"manual"` after any spread, an init on every global `fetch`, and no
  `fetch`/`Request` alias; `sql-text-from-constants` checks every `.exec`
  but a regular expression's, `.map` callbacks and `const` specs only;
  `scope-prefixes-validated` follows a spread name to its initializer;
  `no-cors-headers` reads a template's literal parts (semguard 0.10's
  `ts:template_part`), lifting its documented limit.
- API: a key listing (`GET /kv?prefix=`) looks at no more than 10,000
  keys per page, deleted and expired ones included, and then ends the
  page with a `next`: a prefix with many deleted keys no longer keeps one
  request (and its shard) busy until they are all skipped. A page can
  therefore hold fewer items than `limit`, or none, and still have a
  `next`, which is then not always the last item's key; page until `next`
  is null (the client's `listAll` does).
- Logs: Workers Logs' real-time Issues are turned off
  (`observability.issues.enabled: false`) and query strings are redacted
  from any URL the platform still records
  (`observability.redact_query_string`); docs/deploying.md asks the
  operator to check one deployed line's metadata for the request's URL.
  test/repo-config.test.ts also fails if `logpush` is turned on or a
  `tail_consumers` entry is added.
- Tests: test/repo-config.test.ts's JSONC reader no longer rewrites
  commas inside strings, and its check of jobs that hold `id-token`
  catches `permissions: write-all`, a quoted `"id-token"`, `npm
clean-install` / `npm ic` / `npm rebuild` / `npm ci
--ignore-scripts=false`, and `npx` / `npm exec` of anything but an
  installed devDependency's bin, in `.yml` and `.yaml` workflows.
- Restores: a restore to a state that was replaced more than the
  retention window (30 days) ago fails with `backup_incomplete`, even
  when its log is still in R2 (pruning follows snapshots, so up to about
  37 days are kept). The R2 objects of the large values such a state held
  are deleted 32 days after they were replaced, so the restore could
  have referred to objects already gone.
- Logs: Workers Logs' invocation logs and traces are turned off in
  `wrangler.jsonc` (`observability.logs.invocation_logs` and
  `observability.traces.enabled`, both `false`); the Worker's own log
  lines stay on. Invocation logs are on by default and recorded every
  request's URL (its path names keys, account ids, prefixes and cursors)
  and headers. A deployment made before this keeps writing them until it
  is deployed again, and the lines it wrote stay for Workers Logs'
  retention period (docs/deploying.md, "Workers Logs"). A test fails if
  the setting is removed.

- Logs: a failed Cache API write (`cache write failed`) and an
  unreachable rate limiter are logged by the error's name alone
  (`errorNameFields`, `src/log.ts`), and so is a failed Cache API read
  (`cache read failed; treated as a miss`), which no longer fails the
  request: the read goes to the shard as on a miss. The Cache API's
  messages quote the entry's URL, which holds a key, and a limiter's may
  quote its key, a client address.
- Logs: the slot-move lines name a move's id and shards `moveId`,
  `fromShard` and `toShard` (were `id`, `from`, `to`), a promotion's
  source is `sourceShard` (was `source`), and `restored copy advanced`
  logs `fromLsn` and `toLsn` (were `from`, `to`): those generic names are
  no longer trusted by `log-fields-flat`. Update saved Workers Logs
  queries that filter on them.
- docs/runbook.md: `txnRef` is on the single-slot `kv commit` line too,
  and is the `logRef` of the idempotency key as stored, which for a
  key-scoped client is `@<client>:<Idempotency-Key>`; the instructions
  said to hash the header alone.

- Development only: semguard rules closed against ways around them found
  in review, each a caught fixture example: `log-fields-flat` (a name on
  its list vouches only for a flat value, a member of one of the
  service's records, the shard's name, a domain error's code or a string
  named as the field, so not `{ id: mark.id }`, a destructured `{ id }`,
  `{ state: item.name }` or `{ failure: result.error }`; `id`, `from`,
  `to` and `source` are off the list; the message is a literal or a
  template of flat values; `errorFields` takes a caught error; `log` is
  not aliased, `.call`-ed, `Reflect.apply`-ed, imported as a namespace or
  given spread arguments), `scope-prefixes-validated` (a scope spread from
  a constant, declared or returned as a `ClientScope`, merged with
  `Object.assign` or assigned `.keys =` is checked, and `validatePrefix`
  of something else no longer counts), `env-never-whole` (`Response.json`,
  `jsonResponse`, `new Response`, `Array.from`, a whole value's
  `.entries()`, and any function but a list of the project's own),
  `sql-text-from-constants` (only src/changelog.ts's `placeholders`, of a
  count; a receiver declared with an object type that has `exec`). New
  rules `client-errors-quote-no-input` and `client-requests-no-redirect`.

- Development only: the client's publish job installs with
  `npm ci --ignore-scripts`, so no dependency's install script runs while
  the job holds `id-token` (which can publish the client); a test fails if
  a job holding `id-token` installs with scripts.

- Transfers: a cross-shard transfer committed with a leg lost to a
  restore is put right when it is sent again after a rebalance has put
  both accounts on one shard. The one-shard path answered
  `idempotency_conflict` for ever on finding one leg's entry without the
  other; it now applies the missing leg alone (if the account can take
  it), so the transfer ends whole and its id still moves money once.
  Modelled in `specs/transfer-paths.spock`.

- Development only: new semguard rules `log-fields-flat` (every log
  line's fields are flat: literals, constants, `logRef`s, numbers and
  booleans by their shape, or a short list of identifier names; no
  object spread or logged whole) and `scope-prefixes-validated` (a
  client scope's key prefixes go through `validatePrefix`). Rules closed
  against ways around them found in review, each now a caught fixture
  example: `no-logged-secrets` (`cursor`, `pk`, and `transactionId` /
  `idempotencyKey` but through `logRef`), `domain-errors-logged-by-code`
  (`.stack`, `String(e)`, `` `${e}` ``, `toString`, a local set to the
  message, a destructured message), `env-never-whole` (any name declared
  `Cloudflare.Env`, `Request`, `RequestContext` or `Headers`; `for ... in`
  / `for ... of`), `header-reads-by-constant` (headers aliased, declared
  `Headers` or copied into `new Headers`), `data-routes-reach-objects-via-router`
  (`env` destructured in a data route, `Reflect.get` of `env` through a
  local), `client-bodies-typed` (a body method bound or reached through
  `Reflect.apply` or a computed name, a response destructured) and
  `sql-text-from-constants` (an UPPER_CASE parameter or local set from
  data, a `spec` built from a caller's values, a receiver declared
  `SqlStorage` or aliased, `exec` taken off its receiver).

- `POST /admin/clients` checks each key prefix of a scope as a request's
  prefix is checked (`validatePrefix`): a prefix with a lone surrogate,
  under which no key could be addressed, is refused with
  `invalid_request`.

- Logs: the slot-move lines (`slot move committed`, `slot move aborted`)
  no longer carry the move's copy cursor, whose key could be a key, an
  account id, an idempotency key or a transfer id; they log the move's
  slot, id, shards, state, fence and versions. The single-shard `kv
commit` line names its idempotency key by `txnRef` (its `logRef`),
  not as `transactionId`. `api client created` logs the scope's ledger
  access and how many key and account prefixes it has (0 for every key
  or account), not the prefixes.
  A `SyntaxError` (JSON.parse of stored data quotes what it read) is
  logged by its name alone.

- Slot moves during a deploy: a changed row from a source on older code
  (fewer columns) keeps the target's values of the missing columns only
  when it is still the same row (a hold's attempt, a commit record's
  sequence number). A hold or commit record the source made afresh under
  the same key took the replaced row's `adopted_from` or `peers` before;
  it now gets the schema defaults. (A multi-slot transaction's parts never
  travel with a slot.)

- Multi-slot key-value transactions: a transaction under a reused
  idempotency key no longer drops a promoted copy's restored (or given
  back) part of an earlier transaction under that key. If that earlier
  transaction had committed in the other slots and its record was purged,
  dropping the part left it applied there only. The prepare is refused
  with `transaction_conflict` until the shard's in-doubt check settles
  the part. Modelled in `specs/kv-commit-expiry.spock` (`reused_key`).

- Development only: new semguard rule `sql-text-from-constants` (the SQL
  text of every `sql.exec` is built from the code's own constants and
  table specs; values go as bound parameters). Rules closed against ways
  around them found in review, each now a caught fixture example:
  `client-bodies-typed` (a body iterated with `for await`, piped, or read
  through `Response.prototype.text.call`), `data-routes-reach-objects-via-router`
  (every data route module, not four named ones; stubs taken only in the
  modules that own the objects or run operator flows; `env[name]`),
  `env-never-whole` (an alias, a literal holding `env`, `structuredClone`,
  `Reflect.ownKeys`, `Object.getOwnPropertyNames`) and
  `header-reads-by-constant` (an UPPER_CASE parameter or `let` is no
  constant).

- Docs site: raw HTML in the Markdown is read tag by tag, and every `<`
  that does not start a whole allowed tag is escaped. An unterminated tag
  at the end of an HTML block (`<div` then `onmouseover="..."` on the
  next line, then a blank line) passed through before, and the browser
  finished it with the next block's markup, handler included. Every page
  now also carries a Content-Security-Policy that runs only its own
  inline scripts (by hash) and mermaid from jsDelivr; a browser without
  import map integrity loads mermaid's files unchecked.
  `scripts/build-docs.mjs` checks its sanitiser on known attacks before
  it builds.

- Fix: during a slot move whose source runs older code than the target
  (a rollback in the middle of a move), a changed row from the source,
  which lacks the newer trailing columns, no longer resets them on a row
  the target already holds (a hold's `adopted_from`, the attempt an
  adopted hold goes back to on an abort): it updates only the columns it
  has.

- Behaviour change: a value with a lone UTF-16 surrogate in
  `/transactions/commit` (`"x\ud800y"` in the JSON) answers 400
  `invalid_request`. It was stored as other bytes than it named and read
  back changed. A listing prefix with one (`/admin/restore-keys`) is
  refused the same way.

- Security: a domain error is logged by its code (`errorCode`), never by
  its reason (`errorMessage`): the reason is the text a client sees, and
  names keys, transfer and transaction ids and account ids (`key ... is
being written`, `transfer ... has a newer attempt in progress`). The
  `request failed` line of a 500 no longer carries `reason` either (a
  lost leg's reason names its accounts). Multi-slot key-value commits are
  logged by `txnRef` (the first 16 hex digits of the SHA-256 of the
  transaction id) instead of `txnId`, on the coordinator's and the
  shards' lines. docs/runbook.md, "Logs". New semguard rule
  `domain-errors-logged-by-code`; `no-logged-secrets` also catches a raw
  `txnId`.

- Development only: new semguard rules `header-reads-by-constant` (every
  `headers.get`/`has` names a literal or a constant), `env-never-whole`
  (`env`, a request and its context are never logged, serialized,
  enumerated or spread), `data-routes-reach-objects-via-router` (the data
  routes name no Durable Object namespace) and `client-bodies-typed` (the
  client reads a body only in `readBody`). Rules closed against ways
  around them found in review, each now a caught fixture example:
  `idempotency-keys-client-scoped` and `idempotency-header-validated`
  (an alias of the header's name, a name built at run time),
  `transfer-id-scoped` (a stub's `transfer`/`run` called directly),
  `keys-compared-in-sqlite-order` (`String(key)`, comparator-less
  `.sort()`, `localeCompare`), `server-timing-api-token-only` (a test that
  only contains the comparison), `no-outbound-requests` (`Reflect.*` on
  `globalThis`, computed members of it) and `no-logged-secrets` (account
  and transfer ids only through `logRef`).

- Docs site: mermaid is loaded with subresource integrity (an import map
  of the SHA-384 of every file it can load), links with a scheme other
  than http(s) or mailto render as `#`, and raw HTML in the Markdown keeps
  only a short list of tags and attributes.

- Security: the coordinator's log lines name a transfer by `transferRef`
  (the first 16 hex digits of the SHA-256 of its id) instead of
  `transferId`, and a lost leg's accounts (`lostLegs`) the same way:
  transfer ids usually start with an account's id (the client's default
  is `<from>.<uuid>`), and account ids were logged on every two-phase
  commit. To follow a transfer, filter on
  `printf %s "$ID" | sha256sum | cut -c1-16`, or on `requestId`; the
  shards' lines name it the same way. docs/runbook.md, "Logs".

- Behaviour change: a key-value key with a lone UTF-16 surrogate (half
  of a pair, which has no UTF-8) answers 400 `invalid_request` wherever a
  key is taken (`/batch/get`, `/transactions/*`, `/admin/restore-keys`).
  Such a key could be written through a JSON body but never read,
  written or deleted as `/kv/<key>`, since no path decodes to it. A key
  already stored that way still shows in `GET /kv?prefix=` listings but
  can no longer be named by any route.

- Security, behaviour change: a key-value or transaction
  `Idempotency-Key` that starts with `@` answers 400 `invalid_request`,
  as one starting with `auto:` already did. `@<client>:<key>` is how a
  key-scoped client's keys are stored (below), so `API_TOKEN` or an
  unscoped client sending `@shop:order-1` would have met client `shop`'s
  record of `order-1`. Anyone who sends such keys today must change
  them; transfer ids (`POST /ledger/transfers`) are unaffected.

- Security: idempotency keys and transfer ids are no longer one namespace
  for every client. A client whose scope has `accounts` must use transfer
  ids under one of its account prefixes (403 otherwise); account prefixes
  are new in this release, so no existing client is affected. A client
  whose scope has `keys` gets key-value and transaction idempotency keys
  of its own (stored as `@<client>:<key>`, or by digest when that is too
  long). Before, a scoped client could take an id another tenant would use,
  answering it `idempotency_conflict` or `transfer_in_progress`, and learn
  from the answer that it had been used. A key-scoped client's retry that
  spans this deploy (or a rollback of it) does not find its first
  attempt's record; `API_TOKEN` and unscoped clients are unchanged.
  `docs/api.md`, "Per-client tokens and scopes".

- Security: account prefixes in a client's scope must end in a separator
  (`:` `.` `@` `_` `-`), so that `shop:` cannot also cover `shopify:`. Key
  prefixes are matched as given; the docs say to end them in one.

- Security: a request body's buffer grows as bytes arrive, starting at no
  more than 1 MiB, instead of being allocated at its declared
  Content-Length: a client that declared 25 MiB and trickled bytes held
  25 MiB per request. A short body no longer pins a larger buffer.

- Docs: transfer ids are remembered per account, but reusing one for two
  other accounts may be refused by the first transfer's coordinator or
  applied, depending on where the accounts live; the API reference, the
  README and the runbook now all say to treat them as one namespace.
  `wrangler.jsonc` says what `RATE_LIMITER` counts: per client for an
  authenticated request, per address for a failed one.

- `POST /admin/restore-keys` checks `prefix` and `after` as `GET /kv`
  does (400 for a prefix longer than a key, or an `after` that is not a
  valid key; an empty or null `after` is the start), and reads a body
  large enough for 100 keys of the longest length: the default 4 KiB
  limit refused 100 keys of more than about 40 bytes.

- `GET /kv?prefix=` answers 400 for a prefix longer than a key, or an
  `after` cursor that is not a valid key; both went to the shard
  unchecked.

- Fix: `POST /admin/clients` read its body with the 4 KiB limit of other
  JSON bodies, so a valid scope with long key prefixes answered 413. It
  now reads up to 77,410 bytes, the largest valid scope's JSON with
  every string escaped at its longest.

- Fix: `POST /admin/clients` with a long but valid scope answered 500
  (KV metadata holds at most 1024 bytes). Such a scope is now kept in the
  record only, and `GET /admin/clients` reads it from there.

- Fix: two creations of one client name at once could both answer 201,
  the first handing out a token that no longer worked. The record is read
  back after it is written, and the loser usually answers `409
client_exists`. Not always: two creations, even from one location, can
  still both succeed when neither write lands between the other's write
  and its read-back; list the clients after creating one (`docs/api.md`,
  "Operations").

- Development only: new semguard rules `idempotency-keys-client-scoped`
  (the key-value and transaction routes store an `Idempotency-Key` only
  through `storedIdempotencyKey`), `transfer-id-scoped`
  (`requireTransferId` before any transfer reaches a shard or
  coordinator), `keys-compared-in-sqlite-order` (no `<` on keys, cursors
  or prefixes outside `compareKeys`) and `server-timing-api-token-only`
  (the transfer `Server-Timing` header only for `API_TOKEN`).

- Development only: semguard rules closed against ways around them
  found in review, each now a caught fixture example:
  `secrets-only-in-secretFor` (destructuring, `env[name]`),
  `no-outbound-requests` (any reference to `fetch`), `no-cors-headers`
  (templates, `+`), `no-dynamic-code` (any reference to `Function`,
  indirect `eval`), `no-logged-secrets` (local names set to a path, key
  or object holding one; header names in constants),
  `bounded-body-reads` (`clone()`, brackets, a destructured `body`),
  `validated-query-params` (a destructured `searchParams`,
  `URLSearchParams`, `getAll`, the parameters handed whole to a call;
  checkers by name, not any `validate*`) and
  `idempotency-header-validated` (the header name in another constant,
  a request's headers handed whole to a call).

- Development only: new semguard rules `ledger-account-scope`,
  `error-codes-complete`, `no-await-in-transactionSync`,
  `idempotency-header-validated`, `secrets-only-in-secretFor`,
  `console-only-in-log`, `storage-deleteAll-sanctioned`,
  `domain-errors-not-thrown-over-rpc`, `no-dynamic-code`,
  `validated-query-params` and `clock-orders-nothing`; `r2-writers` now
  allows deletes only in `pruneBackups`, `discardBlob` and the shard's
  trash sweep. Tests check that every error code is documented and that
  every documented route has a fixed metrics name.

- Development only: a spock model of the read cache,
  `specs/read-cache.spock` (pointer and value entries, slow and lost
  puts, planted entries, the digest check, `max-stale` and
  `minSnapshot`), with models of a missing digest check, a missing
  `minSnapshot` check and a pointer stamped when its put lands, each
  expected to fail.

- Promotion: a late fence of an abandoned promotion (a delayed retry, or a
  second Directory run that read it before it was abandoned) no longer
  fences the old shard's slots again for good. Fences and unfences carry
  the promotion id; the old shard remembers a promotion that is over
  (abandoned or purged), refuses its fence and ignores a repeated
  unfence of it, which could otherwise hand back a slot a later promotion
  had given to its copy; the Directory runs one promotion step at a time
  and re-reads the promotion after every call before acting. A copy
  takes over only for the promotion in progress for it, only if it is
  still the restore the plan was made from (source and point), and not
  once the Directory has started abandoning the promotion (it tells each
  copy before any source serves again). Before any copy takes over every
  copy is checked, so a cluster promotion whose later copy is gone is
  abandoned instead of stuck.

- A promoted copy no longer aborts a hold of an earlier, aborted attempt
  of a transfer that the client then sent again and that committed: the
  coordinator answers such a hold (the same leg, an older attempt) with
  the current attempt's decision, waiting while it prepares. Aborting it
  left the transfer on the other leg only, creating money. On a shard
  that was never rewound such a hold is adopted by the next attempt's
  prepare, so nothing changes there.

- Fix: a committed transfer sent again after its coordinator purged the
  record could end on one leg only. On a promoted copy still holding the
  first attempt's leg, the new attempt adopted that hold; if the new
  attempt was given up (the other shard unreachable), its abort dropped
  the hold although the other leg's money had moved. A hold now remembers
  the attempt it was made for when adopted (shard migration 20), an abort
  of the adopting attempt gives it back to that attempt, due for an
  in-doubt check, and the coordinator answers `unknown` for an attempt
  from before its record existed (coordinator migration 5 records the
  first attempt a record knew), so the shard settles it from the other
  leg's ledger.

- Fix: a commit that reached a promoted copy holding an earlier attempt's
  hold of the same leg recorded the leg as lost to a restore
  (`transfer_not_prepared`), though the in-doubt check later committed
  the hold anyway. The commit now applies such a hold as it would have
  been adopted. A leg the coordinator did record as lost is never applied
  later: an in-doubt hold of it (a late prepare) is told to abort. And a
  transfer sent again whose one leg answers "already applied" while the
  other refuses is committed, recording the lost leg, instead of aborted
  with the refusal. The runbook says to put a lost leg right by sending
  the same transfer again once its coordinator forgot it, not with a
  reversing transfer under a new id.

- Fix: a leg the coordinator recorded as lost could still be applied by
  a late copy of its attempt's prepare (which made a fresh hold) followed
  by a late copy of the commit, so `lost_accounts` named a leg that was in
  the ledger and the runbook's repair would have moved the money twice. A
  commit that finds its leg neither held nor applied now leaves a
  tombstone of the attempt (shard migration 22, table `lost_legs`: logged,
  backed up, restored and moved with its slot, deleted after a week), and
  a prepare of that attempt or an earlier one is refused
  (`transfer_in_progress`). The transfer sent again, a later attempt, is
  not refused. `specs/transfer.spock` checks that a leg recorded lost is
  not in the ledger, with three messages in flight. Code older than this
  release cannot restore a backup that holds such a tombstone
  (`backup_incomplete`): after a rollback, restore such a shard with this
  release or a later one.

- Fix: two very late abort messages could undo money a later attempt of
  the transfer had moved, once a promotion rewound a shard. A coordinator
  run that lost the race to decide aborted the legs it had prepared also
  when a newer attempt had replaced its record, though its own attempt
  might have committed (the id sent again after the record's purge); it
  now aborts them only when the record says its own attempt is aborting
  or aborted, and leaves the rest to the next attempt's prepare or the
  in-doubt check. And a late abort of an aborted attempt reaching a
  promoted copy restored to when it held that attempt's leg (a leg a
  later attempt then committed on the shard as it was) dropped the hold,
  leaving the other leg's entry unpaired. A promotion now marks the
  holds it restored, as does an abort that gives an adopted hold back
  (`adopted_from` equal to `attempt`); an abort message only makes such a
  hold due for an in-doubt check, which asks the coordinator about the
  transfer as it is. No migration; older code treats a marked hold as not
  adopted. `specs/transfer.spock` checks a rewound shard with three
  messages in flight and two attempts.

- Fix: the same two very late aborts could leave a multi-slot key-value
  transaction applied in some slots only, once a promotion rewound a
  shard. A coordinator run that lost the race to decide now aborts the
  parts it prepared only when the record says its own attempt is aborting
  or aborted, not when a newer attempt superseded it (its attempt may
  have committed). And a promotion now marks the prepared parts it
  restored, as does an abort that gives an adopted part back
  (`kv_parts.adopted_from` equal to `attempt`): an abort message only
  makes such a part due for an in-doubt check, which asks the coordinator
  about the transaction as it is, so a late abort of a given-up attempt no
  longer drops a restored part whose writes a later attempt committed in
  the other slots. No migration; older code treats a marked part as not
  adopted. `specs/kv-commit-expiry.spock` models late aborts
  (`late_abort`). Also: a coordinator's error for a transfer it has no
  record of names the transfer only as `logRef(id)`, as for key-value
  transactions.

- Fix: a slot move between a shard on older code and one on newer code,
  during a deploy, stalled: the target refused every changed row whose
  column count was not exactly its own (shard migration 20 added a column
  to `holds`). A row from older code, with fewer columns, is now accepted,
  the missing columns getting their defaults. The other way cannot be
  fixed in the older code: the runbook says not to rebalance during a
  deploy.

- Fix: a promoted copy holding a prepared part of a multi-slot
  transaction aborted it when the part was of an earlier attempt of the
  same transaction that then committed, or when the coordinator had
  purged the committed transaction's record (a day after it finished):
  the transaction stayed applied in the other slots only. The coordinator
  now gives an earlier attempt's part with the same fingerprint the
  current decision (and its commit applies such a part instead of
  recording it gone), and remembers each committed transaction's id,
  attempt, fingerprint and slots for a month after its purge
  (coordinator migration 6), answering a part of it `commit`. A
  transaction sent again adopts such a part when it prepares instead of
  replacing it, and an abort of that attempt gives the part back to the
  attempt it was prepared for (shard migration 21), as for a transfer's
  hold.

- Fix: a cluster promotion one of whose copies took over while the
  Directory was abandoning it (a takeover already in flight) carried on,
  but the other copies had recorded it as ended and refused to take over
  for good: their slots answered 503 until an operator intervened. The
  Directory now has those copies forget it again
  (`Shard.reopenPromotion`) before carrying on. A promotion step that
  reaches a shard still running code without the step's method (a
  rolling deploy) is logged as
  `promotion waits for shards not yet upgraded`; the runbook says not to
  deploy or roll back while a promotion is in progress.

- Fix: a retry of the Directory's `endPromotion` that landed on a copy
  after the abandonment was called off (`reopenPromotion`) recorded the
  promotion as ended there again, and that copy refused to take over for
  good. Each abandonment of a promotion is now a numbered round
  (Directory migration 10); the copy remembers the round it reopened
  (shard migration 23) and ignores an end of that round or an earlier
  one, and a shard that is no restored copy (one discarded) records no
  end at all. `specs/promotion.spock` models the late end.

- Fix: a coordinator with no transaction left never forgot the records
  of committed multi-slot transactions it keeps for a month after their
  purge (`kv_committed`): only another transaction's alarm swept them.
  Its alarm is now set for the next one to expire. The table is rebuilt
  without a rowid (coordinator migration 7), one b-tree instead of two;
  the runbook gives its size.

- Fix: a multi-slot transaction sent again, whose new attempt adopted a
  part an earlier attempt had prepared (its abort not yet delivered),
  applied that part's writes with the earlier attempt's expiry, counted
  from the earlier request, while its other parts used the new one's. The
  adopted part's writes now take the new attempt's values and expiry.

- Fix: a prepare of a multi-slot transaction's part that arrived more
  than a day late, after that attempt committed and its commit record in
  the slot expired, made a fresh part, which the in-doubt check (told the
  attempt committed, which the coordinator remembers for a month) applied
  a second time over later writes. A shard now refuses
  (`transaction_conflict`) a prepare of an attempt that began more than a
  day ago: an attempt's number is when it began, and it prepares for
  minutes at most. `specs/kv-commit-expiry.spock` models late prepares.

- Keys are compared in SQLite's order (UTF-8 bytes) wherever the Worker
  or a shard compares them in JavaScript. A paged `/admin/restore-keys`
  by prefix compared live keys with JavaScript's UTF-16 order, so with
  keys holding characters above U+FFFF it could stop a page early and
  leave live keys the copy lacks undeleted; a prefix scan whose `after`
  lay beyond the prefix's range could start again from its first key.

- A multi-slot key-value commit or abort that reaches a shard which no
  longer owns the part's slot (routed with an outdated map) answers
  `stale_map` and is rerouted to the owner. It answered
  `transaction_not_prepared`, which the coordinator took for a part
  committed earlier whose record had expired, so the transaction could
  be reported committed with that part never applied.

- A restore that cannot apply a row image answers `backup_incomplete`
  without SQLite's message, which named tables and columns; the message
  is logged instead.

- A large `PUT` holds less memory. With a `Content-Length` the body is
  written straight into one buffer (a body of unknown length is joined
  once, freeing its chunks as they are copied), a value above the row
  limit is checked for UTF-8 a slice at a time instead of being decoded
  to a string as well, and the bytes go to R2 without another copy.

- `CALLER_RATE_LIMITER` in `wrangler.jsonc` is the documented 6,000 calls
  a minute per caller name; it was 1,000,000 so that the test suite never
  tripped it. The tests now raise it in `vitest.config.ts` instead. The
  docs say that the caller chooses its own name.

- Security: token guessing costs fewer lookups. Once an address is over
  its limit for failed authentications, a client token it sends is
  counted against the address before its record is read from KV, so
  further guesses are refused with 429 without a lookup (`API_TOKEN` and
  cached clients are not held up). Client names that have no record are
  remembered in a small cache of their own and no longer push real
  clients' records out of the per-isolate cache.

- Security: a deployment whose data token (`API_TOKEN` or its `_NEXT`)
  equals an admin token (`ADMIN_TOKEN` or its `_NEXT`) refuses every
  authenticated request with 503 and logs the misconfiguration (never the
  values), instead of letting the data token open `/admin`.

- Security: a transfer's `Server-Timing` header (the path it took and the
  coordinator's phases, which tell whether two accounts share a shard) is
  sent only to `API_TOKEN`, no longer to client tokens.

- Security: ledger scopes have an account dimension. A client's `scope`
  takes `accounts`, a list of account id prefixes; such a client may open,
  read (with entries) and transfer out of only those accounts, though it
  may pay into any account. Absent or `null`, as for every existing
  client, means every account. Before, a client with ledger `write` could
  transfer out of any user account. `docs/api.md`, "Per-client tokens and
  scopes".

- Security: a cached key-value read is checked against the shard. With
  "unchanged" the shard now sends the SHA-256 of the current value, and
  the Worker serves its cached copy only if it matches; anything else
  (an entry planted in the zone's Cache API by another Worker, say) is a
  miss and is overwritten. `max-stale` reads still trust the cache
  without asking a shard: give stratadb a zone of its own
  (`docs/deploying.md`, THREAT-MODEL N6).

- Development only: new spock models `specs/ttl-gc.spock` (collecting
  versions of expiring keys, a write committed after its own expiry
  included) and `specs/kv-commit-expiry.spock` (multi-slot transactions
  across commit-record expiry and coordinator purge), and
  `specs/promotion.spock` now covers a copy discarded mid-promotion, each
  with models of the bugs fixed above expected to fail.

- Fix: discarding a restored copy while its promotion was in progress
  left the source's slots fenced for ever, answering 503. A copy now
  refuses to be discarded while a promotion names it, and a promotion
  whose copy is gone before it took over is abandoned: the source serves
  its slots again and the request answers `409 promotion_refused`.

- Fix: the audit's cluster-wide balance sum (`GET /admin/audit` and a
  cluster restore's report) added each shard's sum as a JavaScript number,
  exact only up to 2^53, so a small amount of money created or lost could
  read as a sum of zero. The sums are now added exactly, consistency is
  judged on the exact total, and the reports gain `exactBalanceSum` (a
  decimal string; each shard's ledger audit gains
  `exactAuthoritativeBalanceSum`). `balanceSum` stays a number.

- Fix: `POST /admin/shards/<copy>/snapshot` on a restored copy that had
  not been promoted never answered, and kept the copy busy: the snapshot
  waited for change records the copy does not keep. It now answers `400`,
  and a snapshot whose log cannot reach its end fails instead of waiting.

- Fix: a promoted restored copy aborted a hold it had restored once the
  transfer's coordinator had forgotten it (a day after it finished), even
  when the transfer had committed and the other leg's money had moved: the
  ledger no longer balanced. A shard now settles a hold no coordinator
  knows from the other leg's ledger, committing it when that leg
  committed. And a coordinator committing a transfer whose leg a restore
  had dropped retried for ever; it now commits the other leg, records
  `transfer_not_prepared` on the transfer and logs an error.

- Fix: multi-slot transactions whose commit records expire part by part.
  A transaction still committing when one part's record expired (a shard
  of another part away for more than a day) was retried for ever; it now
  finishes, answering `null` for that part's versions. And a commit record
  past its expiry but not yet collected counted as present, so a retry
  after the coordinator had forgotten the transaction applied it in busy
  slots and answered "already applied" in quiet ones; expired records now
  count as absent everywhere.

- Fix: a key written with a time-to-live that committed after its own
  expiry (a multi-slot transaction applies its writes at commit, with the
  expiry worked out when the request was parsed) could bring back the
  value it had overwritten once garbage collection ran. A version's
  retention now runs from the later of its expiry and its write, and a
  write's stored expiry is never earlier than the write.

- Development only: GitHub Actions only checks and publishes the client.
  `ci.yml` runs `npm run check` on every pull request and push to `main`,
  on GitHub-hosted runners; `client.yml` publishes the client after that
  check, by npm trusted publishing from the `npm` environment. The deploy,
  latency alert, restore drill, load test and deploy guide check workflows
  are removed, so no workflow deploys, holds a secret or talks to
  Cloudflare. Deploys are manual: `wrangler.jsonc` is the one
  configuration, deployed with `npx wrangler deploy` (KV namespaces
  provisioned on the first deploy, the R2 bucket `stratadb-backups`
  named), followed by the read-only smoke test. `scripts/deploy.sh`,
  `scripts/deploy-config.mjs` and its test, `deploy/*.json`,
  `scripts/teardown.mjs` and `scripts/wait-for.mjs` are removed;
  `scripts/latency-check.mjs` takes `--dataset` in place of
  `--deployment`. The latency check, restore drill, load test and README
  tour are run by hand (`docs/runbook.md`). `docs/deploying.md`, "Deploy
  to your own account".

- Development only: stratadb is a standalone project on GitHub again.
  CI and the client publish run on GitHub Actions (`.github/workflows/`):
  every pull request runs `npm run check` on the Node.js of `.nvmrc` and
  on Node.js 22.12; the client is published by trusted publishing from
  the `npm` environment; Dependabot proposes dependency updates. (The
  deploy and scheduled workflows this first brought are removed again,
  above.) The previous pipeline file, its scripts and `scripts/deps-update.mjs` are removed,
  and so is the release bundle that server tags built, which nothing
  released. `docs/deploying.md`, "Deploying".

- Development only: six more security rules in `.semguard/rules`, and
  two extended. `idempotent-retries`: a method called through
  `withRetry`, `callOwner`, `callSharedOwner` or the Directory's
  `callShard` is on a list of idempotent methods. `bounded-body-reads`:
  request bodies are read only by `src/http.ts`, always with a limit.
  `client-encodes-paths`: the client's paths interpolate only
  `segment(...)` and `keyPath(...)`, and its retried writes send an
  idempotency key. `cache-namespace`: only `src/read-cache.ts` uses the
  Cache API, under the origin from `cacheOrigin`. `errors-carry-no-internals`:
  a caught exception's text never reaches an error response or a
  `DomainError`. `crypto-randomness`: `Math.random` only for backoff
  jitter. `no-logged-secrets` now also forbids logging a path, a prefix
  or an `after` cursor (the `/admin` audit line is a marked exception),
  and `authenticated-routes` holds that `refuseWritesWhenReadOnly` runs
  before any routing.

- Development only: five more security rules in `.semguard/rules`.
  `scoped-data-routes`: no data route reaches a shard, a coordinator, the
  read cache or an R2 object before its token's scope is checked.
  `admin-token-routes`: `/admin` is checked against the admin token and
  only that branch reaches the admin routes, each token secret is read in
  its own branch of `src/auth.ts`, and no data route reaches an operator
  action. `r2-writers`: only `backup.ts`, `large-values.ts` and `shard.ts`
  write or delete objects in the bucket (the orphan sweep deletes
  nothing). `no-outbound-requests` and `no-cors-headers`: no `fetch`,
  socket or WebSocket, and no `Access-Control-*` header, anywhere in
  `src/`. The fixture check now fails when a rule catches none of its
  examples.
- Development only: three more spock models. `specs/backup-restore.spock`
  (log shipping, fuzzy snapshots, pruning, a restore by LSN: exact when it
  succeeds, and always possible inside the retention window),
  `specs/cluster-restore.spock` (copies cut at unrelated points, closeCut
  and settling over three shards: every transfer whole, no hold left) and
  `specs/promotion.spock` (no version issued twice, one owner), each beside
  models of the bugs they rule out.

- `wrangler.jsonc` holds no account's values: its `env` entries are
  gone, and the one configuration deploys to any account
  (`docs/deploying.md`, "Deploy to your own account").

- Slot moves are fenced against late calls. A call that a crashed or
  evicted Directory step left in flight could land after the calls of the
  steps that followed, and: leave an aborted move's target importing for
  good (refusing every later move of the slot to it), freeze an aborted
  move's source for good (its slot answering 503), put a page of the live
  copy over the frozen pass on the target (losing an acknowledged write),
  or, two such calls together, reopen and activate a slot on a shard that
  had released it (two shards owning it). Now every state change of a move
  takes a new number from a counter in the Directory, every slot call
  carries the number of its step's state, and a shard keeps the highest it
  accepted per slot and refuses lower ones; an abort leaves its number
  behind as a tombstone even where it found nothing to undo. A released
  slot takes an import only of a newer move, and an import of an older,
  dead move is replaced by a newer one. Refusals are `slot_state_conflict`.
- An abort whose target cannot be reached no longer waits for it for ever,
  which kept a frozen slot answering 503 while its target was down. After
  30 attempts in a row fail to reach a shard (over a minute), the aborts
  of moves to it go on without it and their sources serve again; the log
  says `slot move aborted without its target`. The target never serves
  the slot, and the next move of the slot there replaces whatever it kept
  (runbook, "Aborting a rebalance"). `GET /admin/shard-map` shows each
  move's `fence` and `abortFailures`.
- Shards get migration 18 (a fence per slot move record, 0 for rows
  already there), the Directory migration 8 (the counter, and a fence and
  an abort failure count per move; moves already under way take fence 1).
  A move in flight across the deploy stays safe: its next calls carry
  fence 1 or more and are accepted, a call the previous version left in
  flight carries none and counts as 0, so it is refused once any fenced
  call has reached its slot, and before that it is ordered as before this
  change. Deploying with no rebalance in progress avoids even that window.
- The R2 objects of large values that no version references are now
  collected. Writes that died between upload and commit, gave up after
  unknown outcomes or were refused after a retry, and values a promotion
  dropped, used to leave their bytes in R2 for ever. An hourly Cron Trigger
  has the Directory sweep `blobs/` a bounded number of pages at a time,
  resuming where it stopped; an object over a day old that no shard of the
  map references or holds in its trash goes to a shard's trash and is
  deleted after the usual 32-day grace period. It waits while slots move,
  stops in read-only mode, and has its own switch, `orphanSweepEnabled` in
  the runtime configuration (on when left out). `GET /admin/orphan-sweep`
  shows its progress, `POST /admin/orphan-sweep` runs it now. Shards get
  migration 17 (indexes to find an object's versions and trash entries by
  its id), the Directory migration 7. Deletions from the trash are now
  logged (`large values deleted from the trash`, with counts and bytes).
- Development only: `specs/large-values.spock` models the orphan sweep
  beside retried writes (with a model of a sweep without its age guard,
  which loses a live value's bytes), and `specs/orphan-sweep.spock` the
  sweep's questions to several shards during a slot move (with a model of
  a sweep without its fence on the map version).
- Development only: `npm run check` ends with `npm run semguard`, which
  checks stratadb's security rules (`.semguard/rules`, CONTRIBUTING.md
  "Security rules"): every route but /health authenticates and is rate
  limited before routing; path parameters are validated before use;
  tokens are never compared with `===`; logs carry no tokens, keys or
  stored values; only their owners write the CONFIG and SHARD_MAP
  namespaces; the request path never touches Durable Object storage.
- Development only: `specs/slot-moves.spock` model-checks slot moves
  (copy while serving with change tracking, freeze, commit, activate,
  release, abort, move ids, stale routing, lost calls and Directory
  crashes): no acknowledged write is lost, one shard owns the slot, an
  aborted move leaves its source serving, and every move ends, beside
  models without the ownership check, change tracking, the freeze, and
  move ids. Its `fixed` model has calls of crashed Directory steps that
  arrive after the restarted Directory's calls, and targets that stop
  answering for good, and the `late_*` and `target_down` models show what
  went wrong there before the fences (see above).
- Development only: `npm run check` ends with `npm run spock`, which
  model-checks `specs/`: cross-shard transfers (money conserved, at most one
  commit, never a stale hold committed), Idempotency-Keys shared by
  transactions and single-slot writes, and large-value cleanup on retried
  writes, each beside a model of the bug its fix closed. `scripts/spock.sh`
  now runs `spock check` (spock 0.16 removed `spock test`).
- A single-slot write that reuses the Idempotency-Key of a multi-slot
  transaction prepared in its slot is refused with `idempotency_conflict`.
  It used to take the transaction's commit record, and the transaction
  then skipped that slot's writes (found by a security audit).
- An internal retry of a large-value write no longer deletes the R2 object
  of the version the first attempt stored, when that attempt was applied
  but its reply was lost (also in key restores).
- `admin` is reserved as a client name, like `default`: such a client
  shared the operator token's rate limit and log label.
- Self-hosted runners are chosen only for runs on `main`, never for a run
  started on another branch; docs/deploying.md says how to make the runners
  themselves refuse other jobs, which is the real control.
- A Directory read shared by the requests of an isolate is waited on for
  at most 2 seconds before a request reads for itself: a read left behind
  by a cancelled request can no longer hang later re-routing.
- Development only: `ws` is overridden to 8.23 (GHSA-37g9-w4hg-h9qr) in
  the test tooling. Remove the override once `@cloudflare/vitest-plugin`
  ships a fixed `ws`.
- Rate limiting counts an authenticated request against its client, and
  only a failed authentication against its address. Callers that share an
  address (Workers in other accounts reaching the public hostname) can no
  longer be throttled by an anonymous caller at the same address. One
  client spread over many addresses now shares one budget (found by a
  security audit).
- `.` and `..` are refused as account and transfer ids: as a path segment
  they fold into another route (found by a security audit).
- A ledger `write` token can no longer transfer out of a system account.
  System accounts can go negative, so that created money, which needs
  ledger access `system` (found by a security audit).
- Every pull request's checks run on GitHub-hosted runners; the client is
  published from a GitHub-hosted runner in the `npm` environment.
- Licensed under Apache-2.0 (server and client).
- A documentation site, built from README.md and docs/ (`npm run docs`)
  and published by hand with `wrangler.docs.jsonc`.
- The audit no longer reports false faults while slots move: copies a
  move leaves on a shard that is not authoritative for the slot are not
  counted (they made transfers look unpaired), and an audit that finds a
  problem mid-move looks again before reporting it.
- `HEAD` on every `GET` route; `Allow` headers list it.
- `GET /health` reports the running Worker version.
- Docs: an error catalog with retry guidance, token scopes, a guide to
  deploying your own copy, data erasure and retention, `SECURITY.md` and
  `CONTRIBUTING.md`.

### 2026-12-07

- **Client scopes.** `POST /admin/clients` takes a `scope`: key prefixes
  and a ledger access level (`none`, `read`, `write`, `system`). Requests
  outside it answer `403 forbidden`. Clients without a scope can no
  longer create system accounts (which mint money); only `API_TOKEN` and
  clients with ledger `system` can.
- Non-GET admin requests are logged as `admin request` (audit trail).
- Binary values: a body that is not valid UTF-8 is stored as bytes (in
  R2) and served as `application/octet-stream`, instead of being refused.
- Keys with a `.` or `..` segment are refused (URL normalization would
  fold them into another key's path).
- `POST /batch/get` reads up to 100 keys in one slot, as documented.
- Revoking a client always answers 204 and always deletes.
- A single-slot commit also answers `snapshots` and `versions`.
- Snapshots of an empty shard are refused (`not_found`).
- 500 responses log their code and reason.

### Earlier

Key-value storage with versions and conditions, multi-slot ACID
transactions, the ledger, expiring keys, large values in R2, prefix
listings and batch reads, an edge read cache that is never stale unless
asked, online resharding, backups to R2 with point-in-time restore of a
shard, a few keys or the whole cluster, per-client tokens, rate limits,
structured logs, tracing and metrics. See the git history for details.

## Client

### 0.6.2

It needs the same servers as 0.6.1.

- `health()` no longer sends the token: the route needs none.
- The README opens with a short summary, and retries and errors have
  sections of their own.

### 0.6.1

Bug fixes only. It needs the same servers as 0.6.0.

- **Fixed: an error's `code` could be an object or a number.** An error
  body that is JSON but not stratadb's (a proxy's or the platform's
  `{"error": {"code": 1102}}`) had its fields taken as they came; `code`,
  `reason` and `requestId` are taken only when they are text, and
  `details` only from an object. Otherwise the error is `http_error`,
  as for a body that is not JSON.
- **Fixed: `kv.getJson` threw a raw `SyntaxError`** for a value that is
  not JSON, its message quoting the value. It is a `StrataError`,
  `bad_response`.
- `branches.discard` documents that it answers `false` when an attempt of
  the same call discarded the branch and its answer was lost.

### 0.6.0

Branches, sagas, feature detection and trace context, matching the
server's 0.2.0. Nothing is removed. It needs the same servers as 0.5.0
(client/README.md, "Server compatibility"). Against an older server, a
call to a feature that server lacks fails as `unsupported`.

- **`traceContext`**: a hook, read once per call (its retries send the
  same), that returns the call's W3C `traceparent` and `x-request-id`, so
  stratadb's logs carry an agent's trace id and step id. A malformed
  value, or a hook that throws, sends nothing and fails no call; neither
  value is ever put in an error. The README shows it fed from a Worker's
  active span.
- **`branches.create`** sends an `Idempotency-Key` (a new one per call,
  or `idempotencyKey` given) and keeps it across its retries, so a retry
  after a lost answer answers the same branch instead of making a
  second. Against a server before this release the key is ignored, and a
  retry can still make a second branch.
- **`mintToken` is never retried**: a retry after a lost answer would
  mint a second token, whose secret the first answer cannot give back.

- **`transactions.commit`** answers `failure` when the server does (a
  commit across slots decided but not confirmed for the keys whose
  version is null).
- **Feature detection.** `server()` answers the server's version and
  features (`ServerInfo`: `version`, `features`, `reported`), from one
  `whoami`, kept for the client's life; `whoami()` refreshes it and
  answers `serverVersion` and `features`. A call of a feature the server
  is known to lack (`ServerFeature`) fails at once with the new code
  `unsupported` (status 0, `retryable: false`), without being sent, and a
  feature's route answering 404 or 405 is checked with one `whoami`
  first, so a missing route is told from a missing key. A server before
  0.2.0, which lists no features, is taken to serve `BASELINE_FEATURES`.
  No call waits for any of it: nothing is asked before the first 404.
  A dry run is never sent to a server known to lack dry runs.
  Branch calls, and `kv` calls with `branch`, need `branches`.
- client/README.md, "Server compatibility": which server each client
  release needs (0.5.0 and 0.6.0: `main` from 2026-12-17 on), checked
  in CI against that server.

- **Branches.** `branches.create(prefix, { ttlSeconds? })`,
  `branches.get(branch)` (with its `diff`, or null once it is gone),
  `branches.propose(branch, { idempotencyKey?, ttlSeconds? })` (a
  `Changeset` with its `branch`) and `branches.discard(branch)`. The
  `kv` calls `get`, `getBytes`, `getJson`, `put`, `putJson`, `delete`,
  `list`, `listAll` and `getMany` take `branch` (a branch's id) to read
  and write that branch, under `/branches/<id>/`; a read on one says
  `branched`. On a branch, `ifVersion` is the branch's own version of
  the key, and `ifBaseVersion` the live one, which rebases the key. A
  read answers null only for the key's own absence: a gone branch
  (`branch_not_found`) or a server without branches (its 404 for the
  route) is thrown. New `StrataErrorCode`s `branch_not_found`,
  `branch_closed`, `branch_full`.

- **Sagas.** `sagas.start(steps, { idempotencyKey?, ttlSeconds?,
dryRun? })` (`Saga`, with `replayed`; `SagaDryRun` for a dry run),
  `sagas.status(id)` (null when unknown), `sagas.list({ status? })` and
  `sagas.cancel(id)`, under the feature `sagas` (types `SagaStep`,
  `SagaKv`, `SagaTransfer`, `SagaVersion`, `SagaStatusName`,
  `SagaOptions`). A `Saga` has `stuckReason` (`in_doubt`, `failing`)
  and its steps `compensationKeys` and `compensationTransfer`.

### 0.5.0

Everything an agent needs from the client, matching the server's agent
features. Nothing is removed; one change of behaviour, marked.

- **Who am I and what did I do.** `whoami()` answers what the token may
  do (`GET /whoami`): client name, kind of credential (`auth`, including
  `"delegated-token"` and `"oauth"`), scope (with `readOnly`), `policy`,
  `budget`, `delegatedFrom`, `expiresAt`, `suspended`
  (`{ since, until, scope }`), limits, and whether the deployment is
  read-only (`Whoami`). `activity({ cursor?, limit? })` reads the
  caller's own activity log (`GET /me/activity`), newest first
  (`ActivityPage`, `ActivityEntry` with `count` and `lastAt` for folded
  repeats).
- **Actionable errors.** `StrataError` has `retryable` and `hint`, the
  server's guidance for its code (`null` from a server that sends none),
  and `details`, an error body's other fields (a schema violation's
  `violations`, an undo's `changed`). Changed: a 429 or 503 marked
  `retryable: false` (such as `misconfigured`) is no longer retried; the
  client retries nothing it did not before. New `StrataErrorCode`s:
  `cursor_expired`, `misconfigured` (after which `outcomeUnknown` is
  false), `lease_held`, `lease_lost`, `claim_lost`, `queue_full`,
  `budget_exceeded`, `approval_refused`, `client_suspended`,
  `changeset_required`, `schema_violation` and `search_unavailable`.
- **Dry runs.** `dryRun: true` on `kv.put`, `kv.delete`,
  `transactions.commit`, `ledger.openAccount`, `ledger.transfer`,
  `kv.undo` and `changesets.propose` checks the write and writes nothing;
  results carry `dryRun` (`DeleteDryRun`, `AccountDryRun`,
  `ChangesetDryRun`).
- **The change feed, attribution and undo.** `kv.changes(prefix,
{ cursor, limit, waitSeconds })` reads a page of the change feed
  (`ChangesPage`, `KvChange`), and `kv.watchPrefix(prefix,
{ cursor, signal })` follows it as an async iterator of
  `{ changes, cursor }` batches, long-polling and retrying with the same
  cursor. `KvChange.by`, `Entry.by`, `Account.createdBy`, and a `by`
  filter on both. `kv.undo({ cursors, prefix, by } | { cursors, keys })`
  (`POST /kv-undo`; `UndoResult`). `LIMITS` gains `changeItems` and
  `changesWaitSeconds`.
- **Leases and queues.** `strata.leases` (`acquire`, `renew`, `release`,
  `get`; `LeaseGrant`, `LeaseState`) and `strata.queues` (`enqueue`,
  `claim`, `ack`, `release`, `extend`, `stats`, `dead`, `requeue`,
  `deleteDead`; `ClaimedItem`, `QueueStats`), and a `fence` option
  (`Fence`) on `kv.put`, `kv.delete` and `transactions.commit`.
- **Change sets and schemas.** `changesets.propose(writes,
{ ttlSeconds?, idempotencyKey?, dryRun? })` and
  `changesets.status(id)` stage writes for an operator's review and
  follow them (`Changeset`, `ChangesetDiffEntry`); `schemas(prefix?)`
  lists the key schemas that apply (`KeySchema`, with `summary`). `put`
  and `transactions.commit` results carry `schemaWarnings` (empty unless
  a candidate schema reported some).
- **Approvals and minted tokens.** `ledger.transfer` answers a transfer
  held for approval with `status: "pending_approval"`, its `approvalId`
  and `expiresAt` (a committed one has `status: "committed"`);
  `ledger.transferStatus(id)` follows it (`TransferStatus`). `mintToken`,
  `listTokens` and `revokeToken` manage tokens for sub-agents
  (`ChildToken`).
- **Search.** `search(query, { prefix?, mode?, limit? })`
  (`POST /search`, opt-in per prefix on the server) answers a
  `SearchAnswer`: `mode`, `results` (`SearchHit`: `key`, `version`,
  `score`, and `snippet` for a text match, optional: absent while the
  index has not read that version yet) and `index`, how far the index
  trails the data (`null` when the token may read no key)
  (`SearchOptions`). New error code `search_unavailable`.
- **Fixes.** `kv.watchPrefix` with a wait of 0 (`waitSeconds: 0`, or a
  `timeoutMs` under 3,000) asked a quiet prefix again at once, without
  end, until it was rate limited; an empty page that did not wait is now
  followed by a pause (the retry backoff, at least a second).
  `kv.changes` with a `waitSeconds` at or above `timeoutMs` timed out on
  every attempt instead of answering an empty page; a long poll's
  attempt now has `timeoutMs` plus its wait as its time limit.

### 0.4.0

- **Breaking:** a `fetch` given without a `url` (beside a `binding`) now
  throws a `TypeError` when the client is made. Before, the requests,
  token included, went over the network to `https://stratadb.internal`,
  a host the application never named (found by the security audit).
- `outcomeUnknown` stays true when an earlier attempt of the same call
  got no answer (or a 5xx that may have been applied) and a retry was
  then refused with a 429 or a 503 that changes nothing; the new
  `earlierOutcomeUnknown` says so. Before, it was false, so a caller
  following the docs could send the write again under a new key and
  apply it twice (found by the security audit).
- **Breaking:** a `token` that is not printable ASCII without spaces
  (one read from a file with its trailing newline, say) now throws a
  `TypeError` when the client is made; trim it first. Before, the request
  failed later, with the platform's error quoting the token.
- **Breaking:** a plain `http:` `url` that does not name this machine is
  refused (a `TypeError`) unless a `binding` carries the requests, and a
  custom `fetch` counts as the network even with a `binding` (the client
  sends through `fetch` when both are given); before, giving both skipped
  the check.
- A `network` or `timeout` StrataError, and an answer whose body broke
  off, name the platform's error by its name (`the request failed
(TypeError)`) instead of copying its message: Deno's quotes the URL,
  which holds a key, and a custom `fetch` can say anything. A Worker out
  of subrequests is named as such.
- An error the client makes for a request it cannot build names the bad
  input without its value. Before, it copied the platform's message,
  which quotes the token, an idempotency key or the URL's password; the
  token, `caller` and `url` are now checked when the client is made (a
  `TypeError`), and header values before each request.
- Redirects are no longer followed (requests are sent with
  `redirect: "manual"`): a redirect is a `bad_response` StrataError
  (outcome unknown), never retried. Following one sent the token, and a
  write's body, wherever it pointed.
- A `url` of plain `http:` is refused unless it names this machine
  (`localhost`, `127.0.0.1`, `[::1]`) or a `binding` carries the
  requests: the token would cross the network in the clear. A `url` with
  a user name or password is refused.
- An answer is read up to `MAX_RESPONSE_BYTES` (64 MiB, exported); a
  larger one, or one whose `Content-Length` says so, is a `bad_response`
  StrataError, never retried, instead of being read into memory whole.

- A lone UTF-16 surrogate in a `kv.list` prefix or `after`, a string
  value of `kv.put`, or a key or value of `transactions.read` /
  `transactions.commit` throws a `StrataError` (status 0,
  `invalid_request`) before anything is sent: a query string or body
  would have carried U+FFFD in its place, listing another prefix or
  storing another value.

- An answer whose body breaks off after its status (a dropped
  connection) is a `StrataError` with code `network` (or `timeout`), the
  answer's status and `outcomeUnknown` true, and is retried under the same
  idempotency key like a lost connection. Before, the caller got a raw
  `TypeError` from reading the body, with no `outcomeUnknown` to test; a
  caller that retried `ledger.transfer` without its own `id` got a fresh
  default id and could move the money twice.
- `timeoutMs` now runs until the whole answer has arrived, its body
  included (values read with `get` and `getBytes` too), not only until its
  headers: a body that stalled hung the call for good and was never
  retried. Raise `timeoutMs` to read large values over a slow link.
- A key or account id with a lone UTF-16 surrogate throws a `StrataError`
  `invalid_request` (status 0, nothing sent) instead of a raw `URIError`
  from `encodeURIComponent`; `kv.getMany` refuses one too. The server now
  refuses such keys (400).
- `kv.getMany` throws a `StrataError` `invalid_request` for a key too
  large for any batch request, instead of sending an empty batch the
  server answers 400.

- `StrataErrorCode` names every code the server answers with: it lacked
  `transaction_not_prepared`, `transfer_not_prepared`,
  `rebalance_in_progress`, `stale_map`, `slot_migrating`,
  `slot_state_conflict`, `backup_incomplete`, `snapshot_in_progress`,
  `restore_target_not_empty`, `client_exists` and `promotion_refused`.
- `kv.getMany` keeps each slot's keys in one batch request where they
  fit, so they are read at one snapshot (before, keys were split at every
  100th, and one slot's keys could be read at two); a slot with more than
  100 keys reports its earliest snapshot. After one request fails, the
  others are cancelled and no more are sent; that first error is thrown.
- `ledger.transfer` without an `id` uses `<from>.<uuid>`, which a token
  with account prefixes may use; a bare UUID would be refused. A `from`
  longer than 91 characters is cut to its first 91, so the id still fits
  128 characters and still starts with the account's prefix.

- `kv.getMany` also splits by the size of a batch request's body
  (`LIMITS.batchBodyBytes`, 128 KiB), not only by its 100 keys: keys that
  JSON escapes (control characters take six bytes each) could make one
  request the server refuses with 413.

- `outcomeUnknown` no longer misreports writes that may have been
  applied: it is true for `transfer_in_progress`, `overloaded`,
  `internal`, `bad_response` and any 5xx other than `read_only`,
  `key_locked`, `stale_map` and `slot_migrating`, including a 502, 504 or
  524 or an HTML 500 without a code. Every 4xx is still "not applied".
- A request the client cannot build (a header value with a newline, say)
  throws a `StrataError` with status 0 and code `invalid_request` at once,
  without being sent; it used to be retried and reported as a `network`
  error of unknown outcome.
- A success whose body is not JSON throws a `StrataError` with code
  `bad_response` (outcome unknown) instead of a `SyntaxError`.
- A call's `signal` leaves no listener behind once the call is over
  (`AbortSignal.any`, or a listener removed after each attempt), and
  also cancels the wait between retries.
- `kv.getMany` keeps at most four batch requests in flight.
- `transactions.update` waits a jittered backoff before re-running after
  a conflict.
- `transactions.read`, `transactions.update` and every ledger method take
  a `signal` (`openAccount` and `account`, `transfer` as a new last
  argument; `entries` in its options). Existing calls are unchanged.

- Published to npm by the Client workflow (`.github/workflows/client.yml`)
  when `version` changes on `main`, with provenance, by npm trusted
  publishing from the `npm` environment.

### 0.3.5

- A key or account id of `.` or `..` is refused with a `TypeError`.
  `encodeURIComponent` leaves dots alone and URL parsing folds such a
  segment into another route, so `kv.get("..")` read `/` and returned its
  body as the value (found by a security audit).

### 0.3.4

- Published from the `npm` GitHub environment, which only `main` may
  enter and which npm's trusted publisher requires. No code changes.

### 0.3.3

- Published by trusted publishing (OIDC): no npm token exists for the
  package. The `repository` field is in the form npm expects. No code
  changes.

### 0.3.2

- Published on npm: `npm install @wonbyte/stratadb-client`, no `.npmrc`
  or token needed, with provenance linking each version to the commit
  and workflow that built it. Versions up to 0.3.1 stay on GitHub
  Packages. No code changes.

### 0.3.1

- Licensed under Apache-2.0. No code changes.

### 0.3.0

- Every failure is a `StrataError`; network failures and timeouts have
  status 0 and code `network` or `timeout`. `error.outcomeUnknown` says
  when a write may have been applied.
- `signal` on every call, to cancel.
- `put` takes `Uint8Array` and `ArrayBuffer` as well as strings.
- `getMany` takes any number of keys (sent 100 at a time).
- `LIMITS` and the `StrataErrorCode` type are exported.
- Requires Node.js 20 or newer (or Workers, Deno, Bun).

### 0.2.0

- `timeoutMs`: a time limit per attempt (10 seconds by default).
- `maxRetryAfterMs`: never waits longer than this for a `Retry-After`
  (30 seconds by default).
- "Too many subrequests" is not retried.

### 0.1.0

- First release: typed key-value, transaction, batch, listing and ledger
  calls with idempotent retries.
