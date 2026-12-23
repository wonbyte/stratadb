# How stratadb works

The design in depth: how keys find their shard, how data moves while traffic flows, how transactions and transfers stay correct, and how all of it is tested. For using stratadb, start with the [README](../README.md); for every route, see the [API reference](api.md).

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
late or duplicated call from one move can never act on another. Every call
also carries a **fence**: each state change of a move takes a new number
from one counter in the Directory, and a call carries the number of the
state its step started from. A shard keeps the highest fence it accepted
for each slot and refuses lower ones. So a call that a crashed Directory
step left in flight is refused once anything later reached the shard,
including the abort of its move, which leaves its fence behind as a
tombstone.

`DELETE /admin/rebalance` aborts a rebalance: moves that have not committed
are undone (the target drops its copy first, then the source serves again)
and committed ones finish. An abort whose target cannot be reached for
over a minute lets the source serve again without it: the
target never serves the slot (nothing told it to activate), and the next
import of the slot there replaces whatever it kept.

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

### Tenant placement

A placement (`/admin/placements`, off until an operator makes one) keeps
the keys under one prefix on shards of their own,
`placement-<id>-shard-<n>`, which hold no other key: a tenant's reads,
writes, keys, values and text searches share no Durable Object with
another tenant's, so its load is not a neighbour's latency, and its text
search timings say nothing of anyone else's data (THREAT-MODEL.md N14).
Two things are still shared: each carve copies its slot's unexpired
idempotency records to the placement's shard, and so to its backups
(below), and semantic and hybrid search use the deployment's one
Vectorize index, as before.

Keys still hash to the same 256 slots (`slotOf` is unchanged). A
placement **carves** its prefix out of each slot: the slot's owner keeps
the slot for every other key, and the placement's shard for that slot
(`slot % shards`) holds the slot for the prefix only. The map carries,
per placement, its prefix and the shard holding its keys in each slot
(the `placements` field of the same versioned document, published with
it); a Worker routes a key to its placement's shard when the slot has
been placed, else to the slot's owner. A map with no placement is the map
as before, and routing does exactly what it did.

Each shard keeps, per slot, its restrictions (table `slot_prefixes`): a
`carved` prefix it is giving up or gave up (`tracking`, `exporting`,
`released`), or the `only` prefix it holds the slot for. The ownership
check every data operation runs reads them **in the same SQL statement**
as the slot's state, so a shard with no placement runs exactly the
statements it ran before (the cost budgets check that), and refuses a
key of a prefix it gave up (`stale_map`), one being frozen
(`slot_migrating`), and one outside its `only` prefix (`stale_map`); of
several keys, any it does not hold makes it `stale_map`, before any
frozen one makes it `slot_migrating`. A Worker with an old map is
therefore refused, reloads the map from the Directory and retries: a
stale map costs a retry, never a write on the wrong shard.

Once a placement exists, a slot is in two **parts**, its keys under the
prefix and the rest, each with its own holder and commit sequence. The
Worker, not the shard, refuses keys of both parts used together (a
transaction, a read at one snapshot, a fenced write and its lease, a
change set, an undo: 422 `keys_not_colocated`), by the placement's
prefix, from when its map has the placement (the map is published when
a placement is made or removed, and an isolate keeps its copy up to five
minutes), so the answer does not depend on how far its migration has
gone; it checks again with every map it routes with, so a map that
learns of the placement mid-request refuses rather than retrying for
ever. It refuses only on a map just read from the Directory (on the way
to a refusal it reads one, at most once in five seconds an isolate), so
a placement's removal never leaves an isolate refusing legal requests.
The Directory writes the map to KV one write at a time, so an older
map never lands after a newer one. Batch reads read each part on
its own, and answers name a part's snapshot `"<slot>@<placement>"`, so
that two sequences are never merged into one number
(`src/cluster/shard-map.ts` `slotPartOf`, `requireWholeSlotParts`).
Splitting a multi-slot transaction by part instead (two parts of one
slot in one two-phase commit) would change what identifies a part
everywhere the protocol names it by its slot: the coordinator's records
and sequences, the shards' prepared parts and their peers, in-doubt
resolution and the audit's pairing; it is not done.

A migration moves a placement's keys **one slot at a time with the
slot-move machinery** narrowed to a key range: the same move ids,
fences from the Directory's counter, change tracking, live pass, freeze
(of the prefix only: the slot's other keys go on being served), frozen
pass, commit of the map before the placement's shard serves, release
(the source deletes the keys and keeps the restriction), and abort with
the target dropping its copy first. Every unexpired idempotency record
of the slot goes with each carve, other tenants' too: a record names no
key (only the client's idempotency key, a digest of its request and the
commit's sequence), so which belong to the placement is not known, and
leaving one behind would let a retry of a write it recorded apply
twice (THREAT-MODEL.md I13). They stay on the source as well. The moves live in their
own Directory table (`placement_moves`), which a Directory from before
placements never reads.

What a placement means elsewhere:

- **Transactions and transfers**: keys of different slots commit through
  the coordinator as before, placed or not; keys of one slot on both
  sides of a prefix cannot (422). The ledger is not placed: accounts stay
  on the slots' owners.
- **Leases and queues** are placed by name, like keys.
- **Search** asks, for a prefix wholly under a placement, only that
  placement's shards; each shard answers which slots and restrictions it
  served, and a read that finds a shard answering for less than it
  expected (a released carve its map does not know of) reloads the map
  and asks again. A shard asked for prefixes that all lie in carves it
  released runs no query at all.
- **Search, push and export** run on placement shards like on any shard
  (the Directory hands its feed settings to every shard in the map,
  placement shards included); rows deleted by a carve's release are not
  changes and are not exported or pushed.
- **Backups and restores**: placement shards are backed up like any
  shard. `restore-keys` routes each key to its holder, and takes keys only
  from a copy of the shard that holds them by the current map (a copy holds
  its slots whole, so a copy of the other side would delete them). A promotion and a
  cluster restore assume whole slots, and are refused while any
  placement holds keys.
- **Rebalancing** moves slots with their carves (the restrictions travel
  on the first page), and is refused while a migration runs.
- **Residency**: every Durable Object of a deployment is in its one
  jurisdiction (`src/cluster/residency.ts`), a placement's shards
  included. A tenant in another jurisdiction is a deployment of its own.
- **Rollback**: a release from before placements ignores the map's
  `placements`, the new table and column. Its writes of a placed key on
  the shard that gave it up are refused by storage (guard triggers made
  by the first carve and dropped once the shard has no restriction left,
  after an aborted carve or a purged slot: THREAT-MODEL.md I62), but it would read those keys
  as missing, and it knows nothing of a carve under way (a frozen one
  keeps refusing its writes, a tracking one keeps recording changes it
  never sends). So from the first migration on, roll back only to a
  release that has placements, unless every migration was aborted and
  no placement move remains, with no slot placed (the rollback check
  plays that case: docs/runbook.md, "Tenant placement").

Not done yet: removing a placement whose keys have moved (moving them
back), spreading a placement's slots over its shards other than by
`slot % shards`, placing ledger accounts, and promotions and cluster
restores with placements.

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
serializable with every other commit. Reads of the keys a part writes
also wait until the part is applied: a part is applied only once the
decision is made, and the others are then either applied or still
locked, so a reader that has seen any part of a transaction can never
afterwards read a key of another part from before it.

### The change feed

`GET /kv-changes` ([API](api.md#key-value)) reads the same versioned
storage in commit order instead of key order. A prefix holds a whole hash
tag, so it lives in one slot, and a cursor is a snapshot of that slot: its
commit sequence. A page is every version of the slot with a sequence
above the cursor whose key is under the prefix (`readChanges`,
`src/kv/kv.ts`, by an index on `(slot, seq)` added in shard migration 25),
whole commits only, and its new cursor is the last commit it returned,
or the slot's sequence when it returned all there was.

- **Nothing uncommitted.** A version reaches `kv_versions` only in the
  `transactionSync` that commits it, with the sequence bump. A multi-slot
  transaction's prepared writes wait in `kv_locks` and land at the slot's
  next sequence when that slot's part commits.
- **Nothing skipped silently.** Collection raises the slot's snapshot
  floor to at least the sequence of every version it deletes (a version
  superseded at `s` raises it to `s`; a tombstone or a value past its
  time-to-live, which nothing superseded, to its own commit), in the same
  transaction. Such a last version is never collected while an older one
  of its key is left, whatever the clock says, so no older value comes
  back. A cursor below the floor, or above the slot's sequence,
  answers `cursor_expired`.
- **Across moves and promotions.** The sequence, the floor and every
  version move with the slot, and the target serves the slot only once it
  is activated, with the frozen source's last changes in, so a cursor
  means the same on the new owner. A promoted copy's sequence and floor
  jump past the fenced source's, so every older cursor answers
  `cursor_expired` there.
- **Long poll.** `Shard.kvChanges` reads; when the page is empty it waits
  for the shard's next write (every `write` wakes every waiter, which
  reads again) or its deadline, at most 25 seconds. The waiters live in
  memory: an eviction or deploy ends the wait early, the call fails, and
  the Worker (or the client) sends it again with the same cursor. The
  Worker passes each routing attempt what is left of the wait, so a slot
  that moves mid-wait is followed to its new owner.

Limits: one feed is one prefix of one hash tag (no feed of the whole key
space, nor of a prefix across tags); a feed reaches back only as far as
the five minutes of retained history, after which a consumer resyncs from
a listing; expiry by time-to-live is not a change; large values are
marked, not inlined; and every write on a shard wakes every waiting feed
on it, each a small indexed read, so a shard holding thousands of
waiting feeds and many writes a second spends noticeable time on them.

### Dry runs, attribution and undo

Three features let an AI agent write with a safety net.

**Dry runs** rehearse the write's own code. A route asked for a dry run
(`X-Stratadb-Dry-Run: true`, `src/worker/dry-run.ts`) calls the Shard's
`dryRun*` RPC instead of the write: the same function body, run inside
`transactionSync` by `rehearse` (`src/shard/base.ts`), which throws at the
end so SQLite rolls everything back: the rows, the change-log rows the
triggers wrote, the idempotency record, a hold or prepared part. Nothing
outside SQLite is touched (no shipping alarm, no waiter woken), and the
route uploads no R2 object and calls no coordinator. Since the answer
comes from the write's own checks, a dry run cannot drift from the
write. A commit across slots and a transfer across shards rehearse each
part's prepare on its own shard instead of running the two-phase commit:
a check of each side at that moment, not a reservation. New RPC names
keep a rolling deploy safe: a Worker of the new code that reaches a
shard of the old one gets "no such method", never a write.

**Attribution** is a nullable column (migration 30) on every row a
change writes: `written_by` on key-value versions, prepared parts, holds
and ledger entries, `created_by` on accounts, set in the same
transaction from the client name the Worker passes as an RPC argument.
The change-log triggers were recreated with the column, so backups,
restores, slot moves and the export stream carry it; a multi-slot commit
carries it in its parts, a cross-shard transfer in its legs and the
coordinator's record (coordinator migration 8). Older rows, and rows
written by old code mid-rollout, read `null`. The feed's `by` filter is
applied by the shard (the cursor still moves past other clients'
changes) and again by the Worker, for a shard of older code that ignores
it. A list of one client's changes across the whole deployment would
scan every slot, so there is none: the filter is per prefix.

**Undo** (`POST /kv-undo`, `src/routes/undo.ts`) is a plan and then an
existing commit. It finds the keys (the prefix's feed after the cursor,
filtered by `by`, or the keys named), reads each at the cursor's
sequence (a snapshot read, within the five minutes versions are kept)
and now, and commits, as one transaction (two-phase across slots), the
old value of each key that changed, or its delete, with every planned key
in `reads` at the version the plan saw. A write that lands between the
plan and the commit fails the commit's condition, so the undo never
overwrites it; the refusal lists the keys. A large value is restored as a
fresh copy of its R2 object, since a reference belongs to the one version
that wrote it and goes with that version's collection.

### Branches

A branch (`src/kv/branches.ts`, `src/routes/branches.ts`) is a
copy-on-write overlay of one key prefix, kept on the shard that owns the
prefix's slot (the prefix has a whole hash tag, so the overlay and every
key under it live together). `kv_branches` holds the branch (its prefix,
slot, client, state, expiry, the change set it became) and
`kv_branch_keys` up to 16 rows: the branch's value of a key (or a
delete), the key's version on the branch (a counter of the branch's own,
whose ETags read `"b<n>"`), and the **base version** the key was first
branched over: writing it again keeps that version, and only a write
with `If-Match` naming the base's version now (a rebase) moves it, so a
proposal never replaces a base write the agent did not see. A request
on a branch has paths of its own (`/branches/<id>/kv/<key>`,
`/branches/<id>/kv`, `/branches/<id>/batch/get`), which a release from
before branches answers 404, never as a request on the live keys. A
read on a branch
reads the base as it is now (the key-value store's latest version) and
puts the overlay's rows over it; a listing asks the base for a page
widened by the branch's deletes, merges the overlay's rows of the range
in `compareKeys` order, and cuts the page at its limit. Nothing is read
at a snapshot: versions are kept for five minutes, a branch for up to
seven days.

A proposal turns the overlay into a change set in three shard calls and
one coordinator call: `freezeBranch` closes the branch (`proposing`,
under the proposal's idempotency key) and answers its rows with the base
now; the Worker refuses the proposal if any base version moved since the
branch wrote over it, then stages the rows as a change set
(`proposeChangeset`, each write conditioned on its base version), and
`markBranchProposed` drops the rows and keeps the change set's id. A
refusal made before the coordinator is called calls `reopenBranch`;
after it, the branch stays `proposing` (it may have staged), refuses
writes, outlives its expiry by an hour, and the same
request again finishes the proposal, or finds the branch `proposed` and
answers the change set from its coordinator. A branch dropped meanwhile
(by a promotion) leaves `markBranchProposed` nothing to mark: the
change set it staged is answered all the same. A discard of a branch
being proposed reserves the key at its coordinator first
(`reserveBranchDiscard`): with nothing of the client's staged under it
(a refusal that would only repeat), the coordinator holds the key for
an hour in the same step (`changeset_discards`, coordinator migration
11), so a proposal still in flight is refused rather than staging after
the discard, and the shard deletes the branch, provided it is still
proposing under that key; anything staged, and the discard is refused. From there
the change set is reviewed and applied as any other, so the approval
checks the versions once more.

Branch tables have no change-log triggers: a branch is never in a
backup, the change feed, the export, the search index or the push. A
slot move or a placement's carve carries them: the frozen pass, after
the slot's changed rows, sends the branches of the slot (or of the
carved range) whole, a few per page (`exportBranches`, `importBranches`;
the cursor's `@branches`), while the freeze refuses every request on
them; the base versions they hold stay valid, as the target has the same
versions. The source's purge then deletes them. A promotion drops a
slot's branches with its rows (`purgeAfterPromotion` answers and logs how
many live ones, and the promotion's answer adds them up as
`branchesDropped`), and a restore starts without any. The shard's alarm
deletes expired branches (`sweepBranches`, 64 a run, outside the write
path's bookkeeping, since the tables have no change log), after one
index step (`MIN(expires_at)`) finds one due; the alarm is armed for a
branch's expiry when one is made, and at the end of each alarm while
branches remain, so a shard with none does one statement for them. A
request off a branch takes no step more than before
(`test/routes/cost-budgets.test.ts`). THREAT-MODEL.md S17 has the
invariants.

### Sagas

A saga (`src/coordinator/sagas.ts`, `src/routes/sagas.ts`) is a plan of
up to 16 steps, key-value commits and ledger transfers, each with its
compensation, that the server runs to its end: every step applied, or
the applied ones compensated newest first. It is not atomic, and that
is what sets it apart from the other ways to write several things:

| Tool                                                  | Atomic                    | Who decides | Undo                                    |
| ----------------------------------------------------- | ------------------------- | ----------- | --------------------------------------- |
| One commit (`/transactions/commit`, across slots too) | yes: all or none, at once | the code    | none needed                             |
| A change set (`/changesets`)                          | yes: one commit           | an operator | none needed (rejected: nothing written) |
| A saga (`/sagas`)                                     | no: one commit per step   | the code    | each step's compensation, newest first  |

Sagas live in the coordinator pool, beside transfers and change sets
(two new tables, `sagas` and `saga_steps`, created by a pool object's
first use of sagas rather than by a coordinator migration, so a
coordinator that only runs transfers and commits never pays for them). All of a client's sagas are in one pool object, the one
`@saga/<client>` hashes to, so its open sagas are counted in one place
(16 at most); the id (`sg_<pool>_<24 hex>`) names the object. The
Worker checks the plan, the scope, the review prefixes and the schemas,
reserves the budgets, and hands it over; the object runs it at once and
answers where it stands, and its alarm runs whatever is left.

The rules that make it end well:

- **Persist before acting.** A step's exact request is stored, and the
  step marked `running`, before it is sent: its idempotency key
  (`@@saga:<id>:<step>.<attempt>`, a key no client may send), its
  conditions, its values, and for a `restore` compensation the values
  the step overwrites, read just before. A compensation is stored the
  same way, under `@@saga:<id>:<step>:undo.<n>` (`<n>` new when it is
  planned again after a definite refusal or an operator's retry).
- **Resolve before deciding.** A step `running` is in doubt. It is
  resolved by sending the same request again, which the shard's record of
  the key (a day) or the transfer id (forever) answers as it did the
  first time. Nothing is compensated, and no later step starts, while a
  step is in doubt: a cancel, the deadline and a lapsed credential wait
  for the answer. Its version conditions make a late first attempt
  impossible once a second was refused.
- **Never resend past the record.** A shard's record of an idempotency
  key lasts a day (`CLIENT_KEY_RETENTION_MS`). A key-value request
  stores when it first left for a shard (just before the call: a wait
  before that, for maintenance mode or a suspended client, sends
  nothing and counts nothing), and is sent again only within an hour
  short of that day (`SAGA_RESEND_LIMIT_MS`); past it, or when a resend
  is refused on a version (which may be about what an earlier send
  wrote), the saga is stuck with `stuckReason: "in_doubt"`, for an
  operator, who checks the keys and either retries (the step planned
  again, under a new key) or abandons it. So a step in doubt holds a
  saga at most 23 hours; a transfer, whose id the ledger keeps forever,
  is resent for as long as it takes.
- **Undo exactly what was done.** A `restore` puts back the values read
  before the step, conditioned on every key being still at the version
  the step wrote, so it never undoes someone else's later write (it is
  refused, retried, and the saga is left stuck). A step's own commit is
  conditioned on the versions read, so the values kept are the ones it
  replaced (a conflict plans the step again, at most 3 times). A
  compensating transfer is a transfer with an id of its own.
- **Ordered by sequence, never by the clock.** Steps run by index, sagas
  are listed by a sequence column, newest first; `Date.now()` only
  expires sagas, bounds resends and spaces retries (2 seconds, doubling
  to 5 minutes; 8 failures in a row leave the saga `stuck`, for an
  operator). A run driving a saga holds it for 30 seconds
  (`SAGA_LEASE_MS`), so the alarm, due meanwhile, looks again later
  rather than firing in a loop.
- **No alarm lost.** The coordinator's re-arming asks, in the statement
  it runs anyway, whether the sagas' tables exist, and reads the sagas'
  due times where they do: an instance fresh after an eviction, or a
  deploy, wakes the sagas recorded by the one before; and an agent's
  look at an open saga re-arms the alarm.
- **Every step as the client.** Each step and compensation passes the
  client's gate (`admitAtGate` in `src/coordinator/changesets.ts`, an
  activity entry `/sagas/step` or `/sagas/compensate`), carries the
  client as `by`, and so meets every shard's suspension check (`writeAs`,
  I63). A suspended client's saga waits (`client_suspended`), forward
  and compensating alike: a compensation is a write too, and pausing
  keeps the kill switch absolute. Maintenance mode (`readOnly`, which only
  the Worker enforces on requests) is checked before every send, and the
  saga waits it out (`read_only`). A transfer the policy holds for
  approval is proposed and waits (`approval`), polled by a read that
  takes no ticket.
- **The credential stands, or the saga compensates.** Before a forward
  step starts, `credentialLapse` (`src/core/credentials.ts`) checks that
  the client record is the one that started it, that a minted token is
  still there and unexpired, and that an OAuth grant is not revoked; a
  lapse cancels the saga. Compensations need only the client: they undo
  what the credential was allowed to do, within the keys and accounts
  checked at submission. A deleted client's saga is left stuck. A saga
  may not outlive the minted token that starts it (refused at
  submission). A Workers OIDC binding is not checked (THREAT-MODEL S19).
- **Budgets at submission.** The request counts one write, each further
  key-value step another, and each transfer and compensating transfer
  reserves its amount by its id; what was never used is given back once,
  when the saga ends.

A step whose keys span slots runs as the coordinator's own multi-slot
commit; a transfer runs on one shard when its accounts share one, and
otherwise through the coordinator that owns its id. A slot move, a
`stale_map` or `slot_migrating` is a retry like any other. Modelled in
`specs/saga.spock`.

### The cached read path

Values are cached under **immutable `(key, version)` entries**, plus a small
pointer entry for the latest version. A normal read asks the shard only for
the current _version_ (cheap) and takes the value from the cache, so it is
exactly as fresh as an uncached read. The pointer records the value's
size: a value of at most 1,024 characters (`SMALL_VALUE_CHARS`) is not
looked up but sent by the shard with the version check, which saves one
Cache API call per read for a few bytes more over RPC; such a read is a
`miss`. A pointer without a size (written by an older release) is read as
before. A client that prefers latency can opt into bounded staleness.

```mermaid
flowchart TD
    r["GET /kv/key"] --> snap{"?snapshot=n<br/>or cache off?"}
    snap -- yes --> bypass["read the shard<br/><code>x-stratadb-cache: bypass</code>"]
    snap -- no --> stale{"Cache-Control:<br/>max-stale=s?"}
    stale -- "yes, pointer fresh enough<br/>and at or above min-snapshot" --> st["serve from cache only<br/><code>stale</code>"]
    stale -- no --> small{"pointer says<br/>a small value?"}
    small -- yes --> m
    small -- no --> ver["ask the shard for<br/>the current version"]
    ver --> hit{"(key, version)<br/>in cache?"}
    hit -- yes --> h["value from cache<br/><code>hit</code>"]
    hit -- no --> m["value from shard,<br/>cache it in the background<br/><code>miss</code>"]
```

Ledger balances never touch the cache. Cache writes run in `waitUntil`
after the response, so a cache failure can never fail a request. A
deployment with a jurisdiction (below) never uses the cache: its entries
are kept wherever the read was served.

### Data residency

A deployment may set `JURISDICTION` (`eu`, `us` or `fedramp`) to keep its
Durable Objects in one jurisdiction. Every stub of a Shard, the Directory
or a Coordinator is taken by `src/cluster/residency.ts`, from the namespace
restricted to that jurisdiction (`env.SHARD.jurisdiction("eu")`); nothing
else in `src/` calls a namespace's methods (semguard
`objects-in-jurisdiction`). The bucket is put in the same jurisdiction in
`cloudflare.config.ts`; KV, Analytics Engine and the logs stay global and hold
no stored values ([deploying](deploying.md#data-residency)).

The same name is a different object in each jurisdiction, so changing the
setting would not move the data: it would reach empty objects. The
jurisdiction a deployment first ran with is recorded in KV (CONFIG
`residency`); before a request reaches any object, the Worker checks the
configured one against it once per isolate and refuses every request but
`/health` (503 `misconfigured`) while they differ. Objects of the earlier
jurisdiction know it from their own id (`ctx.id.jurisdiction`) and hold
their alarms rather than call the new ones. workerd implements no
jurisdictions, so the tests run the Worker with namespace doubles that
record the jurisdiction asked for and return the local objects
(`test/cluster/residency.test.ts`).

### Cross-shard transfers: two-phase commit

A transfer between two accounts on the **same shard** is one local SQLite
transaction. Across shards, a **Coordinator** Durable Object runs
two-phase commit with durable **holds**. Each transfer id belongs to one of
a fixed pool of 64 coordinators, which keep one record per transfer: a
long-lived object is reached quickly, where a brand-new object per transfer
cost a global lookup about as long as the whole protocol. A transfer made
with `API_TOKEN` answers with a `Server-Timing` header giving the path it
took (`local` or `2pc`) and, for `2pc`, the coordinator's phases; a client
token is not sent it, since it tells which accounts share a shard.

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
  transfer is never abandoned. A hold no coordinator remembers (only a
  promoted restored copy can have one) is settled from the other leg's
  ledger: an entry that pairs with it means the transfer committed.
- **Resharding-safe.** Participants are addressed by account through the
  stale-map-aware router, and holds move with their slot.

### Guard rails: approvals, budgets and minted tokens

A client's `policy` ([Guard rails for
agents](api.md#guard-rails-for-agents)) adds three checks, each where the
state it needs already lives:

- **Approvals are a condition on the coordinator's decision.** A transfer
  over the client's threshold is sent to its coordinator with `propose`
  (whatever shards its accounts are on), which records it with an approval
  `pending`, prepares both legs as usual (the money is held), and then
  does not decide: the attempt stays `preparing`, due again at the
  approval's expiry. An operator's approve, reject, or the alarm's expiry
  is a compare-and-set on the approval still pending and the attempt
  still preparing; approve lets the next prepare round decide commit,
  reject and expiry decide abort in the same step. The coordinator is
  the place for it because the transfer's single decision already lives
  there: an approval is one more condition on that compare-and-set, so the
  two-phase commit's guarantees (one outcome, holds released on abort, the
  recovery alarm, the record binding the id) cover it unchanged, and an
  approval id names its pool object, so a decision goes straight to it.
  While it waits, its shards ask the coordinator about the held legs as
  they do for any prepared transfer (every 10 seconds; a pending approval
  answers "pending" and changes nothing). `GET /admin/approvals` reads all
  64 pool objects. Modelled in `specs/approval.spock`.
- **Change sets live in the coordinator pool too** (migration 10 of the
  coordinator): an agent's staged key-value writes, chosen by their
  Idempotency-Key, with a diff computed in the Worker when they are
  staged (each key's version, bounded previews, the JSON fields an update
  changes). Nothing is written or locked until an operator decides, by
  the same compare-and-set as an approval. An approval runs ONE commit of
  every write, conditioned on every staged version, under the
  idempotency key `@@changeset:<id>`: on one slot the shard's
  `commitKeys`, across slots the coordinator's own multi-slot engine.
  A key written since makes it `conflicted`; an unknown outcome leaves it
  `approved` for the alarm, which repeats the same commit, for 23 hours
  at most: past that the shard may have forgotten a commit it applied,
  and the change set ends `applied` with the failure
  `transaction_not_prepared`, for the operator to check. Values are
  deleted once the outcome is known, records a day later. Modelled in
  `specs/changeset.spock`.
- **Key schemas are configuration**, kept in Workers KV beside the
  runtime configuration and checked in the Worker, never in a Durable
  Object: every key-value write route validates its values (a hand-written
  JSON Schema subset, `src/core/json-schema.ts`, with patterns matched by
  a linear-time NFA, `src/core/safe-regex.ts`) before any shard call, so a
  bad value costs no storage work and the shards stay schema-free.
- **Budgets are counted in a Budget Durable Object per client** (and per
  minted token with a budget of its own): fixed UTC windows, an hour for
  writes and a day for transfers, one synchronous reservation at a time,
  a transfer counted once per id and window. The Worker reserves after
  authentication and before routing, and gives a reservation back only
  when the request did nothing.
- **The same object is the client's gate** (`src/budget/gate.ts`,
  `src/worker/gate.ts`), on one of two paths. On the **exact path** (a
  client with a write budget, or `exactSuspension` in its policy) every
  write is admitted there before it is routed, in one synchronous step
  that checks a suspension, counts the write budget and takes a ticket,
  so an operator's `suspend` is seen by the next write with no cache in
  between, and waits for the tickets of writes admitted before it; when
  the write has its answer the ticket becomes an entry of the client's
  **activity log** (route name, status, ids; never keys), through
  `waitUntil`, and a ticket never finished lapses after a minute into an
  entry with an unknown outcome. This path fails closed. On the **cached
  path** (every other named client) a write costs no call before it is
  routed: each isolate keeps the client's suspension answer for 10
  seconds, for writes and reads alike, and the entry is sent once after
  the response; if the object cannot be reached the request goes
  through (fail open) and the entry is dropped and counted. Reads take
  the cached answer on both paths. Repeats of the newest entry (no
  `Idempotency-Key`) fold into it with a count. `API_TOKEN` passes no
  gate.
- **Every shard checks writes against the suspensions too**
  (`src/shard/suspensions.ts`, `src/directory/suspensions.ts`): a
  suspension or a resume bumps the client's version in its object, which
  hands it to the Directory, which hands every suspension a shard lacks
  to every shard (the map's, placement shards included, and the targets
  of moves, carves and promotions under way, which wait until they hold
  them), before `suspend` answers. Each shard keeps them in a table and
  in memory, and refuses a suspended client's write inside the write's
  own transaction (`writeAs`, by the client the Worker attributed), at
  no cost per write, so on either path no write of the client is
  applied once its shard holds the suspension. A hand-over that fails
  is retried from the object's and the Directory's alarms, and a
  shard keeps only a newer version, so a late one changes nothing.
  Change sets are applied under a ticket of the proposer's gate, by the
  route and by the coordinator's recovery alarm alike.
- **OAuth codes, grants and token digests live in the authorizing
  client's object too** (`src/budget/oauth-records.ts`), so a code is
  redeemed and a refresh token rotated exactly once, and a revocation is
  seen within 10 seconds (each isolate keeps a token's positive answer
  that long); the codes and tokens carry the client's name
  so the Worker finds the object without a lookup.
- **Minted tokens are records in Workers KV**, beside the client records:
  a SHA-256 hash, the scope and budget, the expiry and the parent's id
  (and creation time). A minted token authenticates as its client, its
  scope checked again against the client's on every request.
- **A client is its id, not its name** (`src/core/client-id.ts`). A
  client's scope and policy change only by deleting it and creating it
  again, and the client created again is another one: each client record
  has a random id ("c" and 128 bits), and everything bound to one version
  of a client (minted tokens, Workers OIDC bindings, OAuth grants, the
  credential a saga or a change set records, branches) records the id and
  creation time of the record its request authenticated with. One
  function compares them (`sameClient`; semguard `client-identity-by-id`):
  by id when the binding recorded one, so two versions created in the same
  millisecond are two clients, and else by creation time, as before ids,
  so a binding made before this release or by the release before during
  a rollback stands as it did. A branch's rows are compared the same way
  in SQL (`SAME_CLIENT_SQL`). The id is never answered.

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

### Export to Basin (optional)

With a `pipelines` binding named `EXPORT` (docs/deploying.md, "Export to
Basin"), each shard also sends its changes to a Basin Pipelines stream,
from the same change log that feeds the backups (`src/backup/export.ts`). The
export has a cursor of its own, `exported_lsn`, beside `shipped_lsn`. The
alarm reads the records above it in batches of up to 500 records or 1 MB,
keeps those of `kv_versions`, `accounts` and `entries` (internal tables
and physical removals are skipped), sends them, and only then advances the
cursor, in a transaction of its own. While the export is on, the log keeps
every record above `min(shipped_lsn, exported_lsn)`, so neither reader
loses a record to the other; the commit path is unchanged and never waits
for the export.

Delivery is at least once: a send whose cursor update was lost (an
eviction in between) is sent again. Every record names its change
(`shard`, `lsn`) and its row (`(key, seq)` for a key-value version,
`(account_id, version)` for an account or an entry), so a query drops the
repeats. Each version is exported once, by the shard that committed it.
A version marked superseded is logged again (its `superseded_seq` set,
which no commit writes into a new version), and that record is not
exported. A slot moved to another shard is not exported again by its new
owner: each import transaction (`importSlotPage`) records its own LSN
range in `export_imports`, and the export passes over those records
without sending them. A transaction runs synchronously, so nothing else
is logged inside the range, and no commit can be passed over with it; the
ranges also stay out of the backlog that the cap below counts, so a large
import cannot make it skip the commits around it. A restored copy exports
nothing (its alarm does no work); a promoted copy starts its export at its
promotion, as its backup history does, and does not export the restored
rows, which its source exported up to the restore point. What a cluster
restore's settling changed on a copy (holds and transaction parts
committed or aborted at the cut) is the exception: no source exported it,
so the copy keeps those records in its log, and its export starts with
them.

A promotion discards the source's history after the restore point, and
that history is in the stream already, under the same natural keys as
the copy's new history (ledger versions carry on from the restore point).
So the source marks it: when it gives up a slot, its stream gets a
`superseded` record (`source`, `copy`, `restored_lsn`, `slot`, null for
every slot in a cluster promotion) at an LSN above every record it
discards, and a consumer drops the source's records of that slot with
`restored_lsn < lsn <= ` the marker's `lsn`. The copy's stream gets a
`promoted` record when it takes over. With those dropped, each natural key
names one row again (docs/deploying.md has the query).

A failed send backs off from 15 seconds to 10 minutes. The records the
stream has not taken stay in the shard, so their number is bounded: while
sends keep failing, past 200,000 records or 256 MiB that R2 already has,
the export skips ahead to `shipped_lsn` and logs the range, which the R2
log segments still hold. A stream that takes every send is never skipped
for: the export runs only in the alarm, up to twice what a run ships (in
records and bytes), and the alarm comes back at once while records
remain, so it keeps up with shipping. Turning the export off (removing the
binding) lets the log go as far as R2 has it.
With a data-residency jurisdiction set, the export is refused unless
`EXPORT_LEAVES_JURISDICTION` repeats it, since Basin Pipelines is not bound
to a jurisdiction.

### Search and change push (optional)

Two more readers of the change log, each off until an operator sets a
prefix (`PUT /admin/search/<prefix>`, `PUT /admin/push/<prefix>`). The
Directory keeps the settings (`src/directory/feeds.ts`, its migration 11)
and hands them to every shard, and to a move's target or a promotion's
copies before they serve; a shard keeps its copy (`feed_config`) and does
the work from its alarm, never on the write path.

- **Search** (`src/backup/search-index.ts`). Each shard keeps a
  contentless FTS5 table (the index only, not the text again) of the
  values under the indexed prefixes, in its own SQLite database beside
  the data. A new prefix is built from the data a
  page at a time; then the alarm reads the log above `indexed_lsn` in
  batches and refreshes each key it names from the data as it is now, so
  replaying a record twice changes nothing, and a delete or an expiry
  removes the entry. Records missing from the log (the log was trimmed
  past the cursor, a promotion, a restore), or an index more than 200,000
  records behind (which would keep the log from being trimmed), rebuild
  the index from the data. With the `AI` and `SEARCH_VECTORS` bindings,
  keys whose text changed are queued, embedded by Workers AI and upserted
  into Vectorize with the key as metadata, with backoff when either
  refuses. A vector's id names the shard that made it, so a shard can
  always delete its own: when a key goes, when its slot moves away or is
  purged after a promotion, and when a prefix is removed (the index stays
  on until those deletes are done).
  `POST /search` (`src/routes/search.ts`) narrows the request to the
  token's prefixes first, asks every shard (text) or Vectorize with a key
  range filter per prefix (semantic), checks every hit on the slot's
  owner (`searchCheck`: live, in scope, its current version), and fuses
  the two rankings by reciprocal rank for `hybrid`. A text hit is scored
  from its own text (the query's words it has, then their share of its
  words), never by bm25, whose weights come from every key in the shard:
  nothing in an answer depends on keys outside the caller's scope.
  A search no index covers is answered `search_unavailable` by the
  shards; so that a client that keeps asking does not make every shard
  work each time, the Directory publishes the indexed prefixes to Workers
  KV (`search-prefixes`, before it answers the operator), and a Worker
  that read them refuses the same search again without asking any shard,
  for at most 30 seconds after the shards last refused it
  (`src/worker/search-coverage.ts`). So a prefix indexed meanwhile is
  served at most 30 seconds after its `PUT /admin/search`, however late
  KV is; without the record (a deployment that never indexed anything, or
  a Directory from before it) every search asks the shards, as before.
- **Change push** (`src/backup/push.ts`). With a `CHANGES_QUEUE` binding,
  each shard turns its log records of the pushed prefixes into messages
  (the export's records, with the key's `slot` and `seq` and the writer)
  and sends them with `sendBatch` in bounded batches; only then does a
  step of its own move `pushed_lsn` past them, so delivery is at least
  once and a consumer applies a change only if its `seq` is newer.
  Records a slot move imported are skipped (the source pushed them). A
  queue that refuses is retried with backoff while the log keeps the
  records, up to a cap; past it, and for records missing from the log, a
  `gap` marker is sent. A promotion records a `superseded` marker per
  slot with the slot's last `seq` before the restore point. Markers wait
  in a table of their own, so a skip never passes over one. Modelled in
  `specs/push.spock`.

While either is on, the log keeps every record above the lowest of
`shipped_lsn`, `exported_lsn`, `indexed_lsn` and `pushed_lsn`
(`truncateLog`). Both are described for users in docs/api.md, "Search"
and "Change push".

### Large values and the orphan sweep

A value over 64 KiB, or one that is not text, is uploaded to R2 under
`blobs/<random id>` first; the shard then commits an ordinary version
whose row holds only a reference to the object. When garbage collection
drops the last version referring to an object, the shard puts the object
in its trash, and its alarm deletes it 32 days later: longer than backups
reach back, so a restore to any point they cover finds every object it
needs.

Some objects are never referenced: the write's Worker died between upload
and commit, the request gave up after outcomes it could not know, or it was
refused after a retry (an earlier attempt may have been applied, so it
keeps its upload). A promotion drops what the old shard took in after the
copy's restore point, objects included. The **orphan sweep** collects
these (`src/directory/orphan-sweep.ts`). It runs in the Directory, the one object
that knows every shard and every slot move, driven by an hourly Cron
Trigger, and works through `blobs/` a bounded number of pages per run,
saving its place after each page:

- it ignores objects uploaded less than a day ago. Only the request that
  uploaded an object can commit it, and a request's retries are over in
  seconds; a day is also the longest idempotency record;
- it asks every shard of the map about a page of ids at once, through an
  index on the object id; an object is in use if any version a shard keeps
  refers to it (superseded and expired ones included), if it is in a
  shard's trash, or if a shard that handed its slots on in a promotion
  needs it;
- answers taken while a slot changes hands could miss a reference that
  moved from a shard not yet asked to one already asked, so the sweep does
  nothing while a move or promotion is under way and throws a page's
  answers away if the map version changed while it asked;
- an unused object goes to a shard's trash, and is deleted after the same
  32 days as any other: nothing references it now, so by then no
  restorable point can either.

### The operator console (optional)

`GET /admin/console` (`src/routes/console.ts`) serves one static page,
built at build time by `scripts/build-console.mjs` from
`operator-console/` (`page.html`, `console.css`, `console.js`) into
`src/routes/console-page.ts`, with the SHA-256 of its one script and one
style, which its Content-Security-Policy allows and nothing else. It is
served only when the deployment sets `ADMIN_CONSOLE` to `on`, before
authentication (it holds no data) but after the per-address rate limit,
and reaches no object, KV namespace or bucket. The page is a client of
the `/admin` API like curl: the operator pastes the admin token, which
the script keeps in a variable (never storage, cookies or the URL), and
every view and action is a request to an existing `/admin` route with
it. It added one read route, `GET /admin/clients/<name>` (a client, its
suspension, budgets and minted tokens). Values from the API reach the
DOM as text only; the CSP also requires Trusted Types, so an HTML sink
throws in Chromium. THREAT-MODEL.md, S20.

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
| How to give a tenant its own shards     | Carve a prefix out of each slot, with the slot-move steps    | No new hashing: keys keep their slots, and the fenced move machinery is reused for a key range         |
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
    gate["npm run check"] --> types["cf workers types<br/>tsc (strict)"]
    gate --> fmt["prettier --check"]
    gate --> docs["docs build:<br/>every link checked"]
    gate --> semguard["semguard: security rules<br/>over the code's syntax"]
    gate --> tests["vitest in workerd<br/>700+ tests"]
    tests --> unit["unit: hashing, validation,<br/>retry, migrations"]
    tests --> crash["crash matrices: every durable<br/>step of 2PC and slot moves"]
    tests --> chaos["fault injection: drops,<br/>duplicates, overload, evictions"]
    tests --> lin["Wing-Gong linearizability<br/>checker on concurrent histories"]
    tests --> inv["cluster audit: money conserved,<br/>transfers whole, one owner per slot"]
    gate --> spock["spock: every behavior of<br/>small models of the protocols"]
```

| What                          | Where                                         | Checks                                                                                                   |
| ----------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Invariant checker             | `GET /admin/audit?deep=true`                  | money conserved, every transfer whole, each slot has one owner                                           |
| Fault injection               | `test/support/chaos.ts`                       | dropped requests and replies, duplicates, overload, evictions                                            |
| Linearizability checker       | `test/support/linearizability.ts`             | concurrent histories of one key against a register model                                                 |
| Crash matrices                | coordinator and directory tests               | every durable step of 2PC and of a slot move                                                             |
| Eviction tests                | `test/shard/eviction.test.ts`                 | objects dropped from memory mid-work finish from storage alone                                           |
| Load test                     | `scripts/load.mjs`                            | throughput and latency, then balances, counters and the audit                                            |
| Models                        | `specs/*.spock`                               | every interleaving of the riskiest protocols at a small size, and proofs for any size                    |
| Security rules                | `.semguard/rules/*.dl`                        | the security invariants, over the code's syntax                                                          |
| Rollback check                | `npm run rollback`                            | the previous release on storage the new code wrote, and back                                             |
| Compatibility check           | `npm run compat`                              | this client against the oldest supported server's Worker                                                 |
| Agent evaluation              | `test/e2e/agent-eval.test.ts`                 | a scripted agent recovers from every error code through MCP                                              |
| Cost budgets                  | `test/routes/cost-budgets.test.ts`            | per request: object RPCs, SQL statements, KV, R2, Cache calls                                            |
| Property tests                | `test/support/fuzz.ts`                        | schemas, patterns, validators and key order, on seeded inputs                                            |
| Cluster simulation            | `test/sim/`                                   | every feature at once, under seeded faults: see below                                                    |
| Operator console in a browser | `test/browser/console.mjs` (CI job `console`) | attacker-shaped values render inert, the token stays in memory, each action sends its documented request |

The cluster simulation (`test/sim/`, in the style of FoundationDB's
simulator) runs the whole Worker, in workerd, against a mixed workload
driven by one seed: key-value puts, gets and deletes with idempotency keys,
one-slot and two-slot transactions, large values kept in R2, keys with a
time-to-live, writes under a key schema, ledger transfers from small
balances (held for approval over a limit), leases with two contenders and
fenced writes (some from a holder that lost the lease long ago), queue
claims, acks and releases (some after the claim lapsed),
change sets proposed, approved and rejected, branches made, written,
read through, then proposed or discarded, undo, minted tokens with
budgets, a client suspended and resumed on the exact and the cached path,
search turned on and off for a prefix, a client scoped to one hash tag
trying keys, accounts, the ledger, search, change sets, leases and queues
outside it, and the operator's slot moves (started, stepped, aborted),
maintenance mode, backups, restores of a point, restore-keys and the
promotion of a restored shard. The seed also decides the faults: a
Durable Object call, from the Worker or from another object, lost before
or after its effect, overloaded, or its object evicted mid-call
(`state.abort`); a request or its answer lost between client and Worker;
stale Workers KV reads; an isolate's caches lost, as when a new isolate
starts; dropped Cache API puts; alarms delayed; the clock jumping; and the
client retrying, then settling what it could not learn. The clock is
virtual (`Date.now`; a sleep of up to two seconds moves it when it fires,
and one cancelled first moves nothing), ids and jitter come from the
seed, and alarms run only when the simulator runs them, so a seed replays
the same way every time, whatever ran before it: each starts from an
empty cluster at a clock of its own (a test runs one first and again after
others, and compares the histories and their digests). The change push
and the export are not covered: their bindings are off in
`cloudflare.config.ts`. After the run the faults stop, everything settles, and the
checkers look at the whole history: key-value linearizability per key
(with versions that never go back, and no value of a write that failed
ever read), the deep audit and the ledger (double entry, no user balance
ever negative after any entry, each transfer applied at most once,
balances equal to the committed transfers), lease fencing, at most one
live claim per queue item and no ack after a claim lapsed, change sets all
or nothing and never over a value written after staging, no value
written on a branch read from the base before its change set was
approved (and a branch reading its own write), a value with a
time-to-live never read after its expiry, a key schema enforced once the
caches are cold, every request outside a client's scope refused with 403,
nothing a suspended exact-path client sent after the suspension's answer
landing,
search equal to a scan of the data, every shard's backup restoring to the
same digest, and one owner for every slot. Three seeds run in
`npm run check`; `npm run sim -- --seeds 200 --from 1000` runs more
(`--concurrency 3` interleaves the actors' steps, which is not
reproducible), and `.github/workflows/sim.yml` runs 200 new seeds of each
mode every night. A failing seed prints the command that replays it
([CONTRIBUTING](../CONTRIBUTING.md#the-cluster-simulation)).

The rules in `.semguard/rules` are checked by
[semguard](https://github.com/leostera/semguard): each is a small Datalog
program over the code's syntax and names that holds one security invariant
(every route authenticates first, data routes check the scope before a
shard, only idempotent methods are retried, nothing logs a key, ...), and
`.semguard/fixture` holds a caught and an allowed example of each, so that
a rule cannot pass by matching nothing. [CONTRIBUTING](../CONTRIBUTING.md#security-rules)
lists them.

The models in `specs/` are checked by [spock](https://spock.leostera.dev),
which tries every behavior of each and reports the shortest one that breaks
what must hold. Each file says in its header what it covers, what must hold
and what it leaves out, and puts a model of the bug a fix closed (expected
to fail) next to the model of the code as it is (expected to pass).

Every spec but `slot-moves` also has a model named `proved`, whose
invariants spock proves by induction (`spock prove`) instead of by search
at one size. Most leave a constant or a type unbound, and the proof holds
for every value of it: any number of attempts and of messages in flight
for a transfer, any number of commits for the change push. Where the
invariants alone do not carry the induction, the spec states the stronger
facts that do (`inductive`): they say why the protocol is right, state by
state. Four proofs take too long for `npm run check` and are kept in
`specs/proofs/`, each a model of the spec of the same name (`npm run
proofs`; `.github/workflows/proofs.yml` runs them when a spec changes).

What is only searched, not proved: slot moves (two moves, three writes and
two faults between two shards; `slot-moves` states the facts that should
carry a proof, and searches them too, but spock's solver runs out of time
on a few steps); every liveness property (that a move, a saga or a
promotion ends), which no proof here covers; a transfer with a shard
rewound (the `rewound` models of `transfer`); the late, repeated and
concurrent steps of a promotion (`steps` in `promotion`); and a multi-slot
commit with a shard rewound (`Rw` in `kv-commit-expiry`).

A model can drift from the code it describes. For leases, queues and the
idempotency-key rules the check ties the two: a test
(`test/kv/lease-trace.test.ts`, `queue-trace.test.ts`,
`idempotency-trace.test.ts`) runs the real rules step by step with time
injected and records each run, the recorded runs are committed under
`specs/traces/`, and `spock trace` checks that each is a behavior of its
spec's model `traced`, and that together they take every action named in
`scripts/spock.sh`. The test fails when the code no longer runs as
recorded, and spock fails when a recorded run is one the model does not
have. Not recorded: for leases the sweep, a backup and a promotion; for
the idempotency key a coordinator's crash, and the coordinator's own
steps, which are the test's (the shard's are the real code).

The files:

| File                             | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Bug models                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `specs/transfer.spock`           | Cross-shard transfers: prepare, commit, abort, give-up, in-doubt checks, retried and reused ids, lost messages; a shard rewound by a promotion, settling its restored holds; a committed transfer sent again after its record's purge, its hold adopted, the attempt given up: whole at quiescence, money conserved, a leg recorded lost never applied later, nor in the ledger while its record is kept (with three messages in flight, a late prepare and commit of its attempt included); with two attempts and three messages in flight, a very late abort or losing run of the first attempt reaching the rewound shard                                                                                                                                                                                        | Holds without attempt numbers (audit finding H1): money lost, a stale hold committed; a rewound shard without decideForgotten, or with a hold of an earlier attempt aborted; an adopted hold dropped by the adopting attempt's abort; an earlier attempt's hold aborted by a commit; a lost leg applied by a late in-doubt check, or by a late prepare and commit with no tombstone; a superseded run aborting a committed attempt's leg, and a late abort dropping a restored hold that a later attempt committed                                                                                        |
| `specs/transfer-paths.spock`     | One transfer id through the coordinator while its accounts are apart and the one-shard path once a rebalance put them together, with a leg lost to a rewound shard: each leg applied at most once; a resend on one shard puts the lost leg right                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | The one-shard path refusing a half-applied transfer for ever; a heal that applies the whole transfer again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `specs/approval.spock`           | A transfer held for an operator's approval: approve, reject and the expiry racing, the legs prepared before or after the decision: one decision takes effect; money moves at most once and only on an approval given before the expiry; a refused transfer moves nothing and holds nothing once settled                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | An approve that does not check the expiry in its own step; decisions without the compare-and-set (a double approve)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `specs/changeset.spock`          | A change set staged for review: approve, reject and the expiry racing, a direct write to a staged key in between, the commit repeated after an unknown outcome: one decision takes effect; the writes are applied at most once, all or none, and never over a write made after staging                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | An approve that does not check the expiry in its own step; a commit without version conditions (a lost update); decisions without the compare-and-set (a double approve)                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `specs/saga.spock`               | A saga of two or three steps run under lost answers, lost sends, refusals, failing compensations, a cancel, an eviction, and a day passing with a step in doubt and its idempotency record expiring: each step applied at most once and its compensation landed at most once; a step marked failed applied nothing; a first send refused for good fails its step; completed means every step applied once, compensated means every applied step undone; stuck shows the step in doubt or whose compensation did not land; every saga ends (completed, compensated or stuck) under fair alarms; and none is stuck before a call has failed, gone unanswered or aged                                                                                                                                                  | The compensating phase kept only in memory, an eviction skipping the compensations left (`compensation_skipped_on_crash`); a saga stuck at the first compensation that fails (`stuck_at_first_failure`); a step sent again without its idempotency key (`rerun_without_idempotency`); a step with no answer taken as failed and the others compensated at once (`compensated_before_outcome_known`); a step in doubt sent again after its idempotency record expired (`resend_after_expiry`); a refusal the shard throws taken for a call that failed, the step left in doubt (`thrown_refusal_in_doubt`) |
| `specs/kv-idempotency.spock`     | An Idempotency-Key shared by a multi-slot transaction, a single-slot write and a lease or queue call: the key is never taken from a prepared part, and a transaction decided to commit can commit in every slot                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Before commit 60bc21a, and with half of its fix; a lease or queue call recorded under a prepared transaction's key (`keyed_takes_key`, `keyed_takes_key_stuck`)                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `specs/large-values.spock`       | Large-value objects in R2 on retried writes, with the orphan sweep beside them: never lose a referenced object, and which orphans may be left                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Before commit 60bc21a; retries slower than version collection; a sweep with no age guard                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `specs/orphan-sweep.spock`       | The orphan sweep asking several shards while a slot moves                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | A sweep with no fence on the map version                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `specs/slot-moves.spock`         | Slot moves: live copy, change tracking, freeze, commit, abort, move ids, fences, stale routing, crashes, late calls, a target gone for good                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | No ownership check, change tracking or freeze; no move ids (before 992e482); no fences                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `specs/placement.spock`          | Tenant placement: a placed prefix carved out of a slot with the slot-move steps, writes from Workers with any map and from the release before placements racing the migration and an abort: no acknowledged write lost, one shard takes writes of a placed key, a write is accepted only by the key's holder                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No change tracking; no freeze; an ownership check without the restrictions (a stale map writes on the wrong shard); no guard triggers (a rolled-back Worker writes a placed key on the shard that gave it up)                                                                                                                                                                                                                                                                                                                                                                                             |
| `specs/holds-paging.spock`       | The live copy of a slot's holds across a deploy or rollback mid-copy: every hold reaches the target; an account with more holds than a page is the known limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Pages that end inside an account (the code of 83be5c5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `specs/move-alarm.spock`         | The Directory's alarm with one move that fails for good: every other move still ends (per-move backoff)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | A failed step ending the alarm's run (the code of 83be5c5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `specs/shard-alarm.spock`        | A shard's alarm once its clients stop writing: it comes to rest, its log shipped and its tombstones swept                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | A sweep that writes on every run, arming the alarm again each time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `specs/alarm-kept.spock`         | A Durable Object's one alarm and the calls that set it (a shard's writes, a Directory call, the end of an alarm run): it is never later than the earliest time waiting work asked for, and that work gets a run                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | A shard's every write setting the alarm a delay from itself (`schedule_moves_later`; under steady writes it never fires, `schedule_starves`); the Directory's run ending over the time a call set meanwhile (`end_overwrites`)                                                                                                                                                                                                                                                                                                                                                                            |
| `specs/backup-restore.spock`     | Log shipping, fuzzy snapshots, pruning and a restore by LSN: exact when it succeeds, always possible inside the retention window                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Replay from the snapshot's end; pruning at the base's end; the target checked before a gap (before 4add856)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `specs/cluster-restore.spock`    | A cluster restore over three shards: copies cut at unrelated points of their logs, closeCut, settling restored holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | No closeCut; one round of it; every restored hold released                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `specs/promotion.spock`          | Promoting a restored copy: fence, promote, commit, with writes routed by a stale map: no version names two values, one owner; a copy discarded meanwhile: the slot is served again; late, repeated and concurrent steps, two promotions, two copies, a copy restored again, three copies one of which takes over while the promotion is abandoned, the operator restoring copies as planned, an abandonment's end landing again after it was called off, its reopens landing late: the map's owner owns each slot once no promotion is stored, every promotion ends, and one carried on reaches committed; a source that refuses its fence for good: the promotion is abandoned at its deadline and ends                                                                                                            | No sequence jump; the sequence read before the fence; the copy owning the slot first; a copy discarded mid-promotion, with and without discardCopy's check; two Directory runs at once; calls without the promotion id (a late fence, a late unfence); no plan check; abandoning without telling the copies; only the first copy checked; a promotion carried on after a takeover without reopening it on the other copies; a late end of the called-off abandonment re-ending a copy; no fencing deadline                                                                                                |
| `specs/promotion-commit.spock`   | A promotion's commit step and a change of placements, which is a new map version too: the promotion moves on to purging only once the map names its copies, and it ends                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | A placement changed while the promotion waits to commit, its version taken for the commit (`placement_during_promotion`); the commit's check of the slots alone keeps the rows (`slots_check_alone`) but never ends (`slots_check_alone_stuck`)                                                                                                                                                                                                                                                                                                                                                           |
| `specs/ttl-gc.spock`             | Collecting a key's versions when values expire, a write committed after its own expiry included: a reader never sees a collected-away value come back                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | An expired version collected from its expiry, not its write                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `specs/gc-batch.spock`           | Collection a batch at a time across several keys: a batch that ends between a tombstone and the version it deleted never brings the value back                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Tombstones taken before the versions they superseded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `specs/kv-commit-expiry.spock`   | Multi-slot transactions across the expiry of their parts' commit records and the purge of their coordinator record, and commits routed to a former owner: applied whole on a retry, committed only once every part applied; a committing transaction ends. Aborts, attempts, in-doubt checks and a slot rewound by a promotion to holding an earlier attempt's part or a purged transaction's part: all or nothing at quiescence, also with aborts that arrive late; prepares that arrive late, a day on: no slot applies an attempt twice; the key reused for another transaction after a purge                                                                                                                                                                                                                    | An expired record counted until collected; finish repeating `transaction_not_prepared`; ownership checked after the part; an earlier attempt's part aborted; a purged committed transaction forgotten; a rewound part dropped by a resent attempt's prepare; a late prepare of a committed attempt applied again; a superseded run aborting a committed attempt's parts; a late abort dropping a restored part a later attempt committed; a reused key's prepare dropping a restored part of a committed attempt                                                                                          |
| `specs/change-feed.spock`        | The change feed of two slots on two shards: single-slot commits, the parts of a two-slot transaction, collection raising the snapshot floor, a slot move with its live and frozen copies, pages of one and two changes: every committed change at or below the cursor delivered, once, or `cursor_expired`; no prepared write delivered                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | The cursor moved to the head past a page cut by `limit`; reads served by the move's target before its data landed; collection without raising the floor to the version (the code before the feed, for a key's only version past its time-to-live); a prepared part shown                                                                                                                                                                                                                                                                                                                                  |
| `specs/read-cache.spock`         | The read cache of one key: value and pointer entries, puts without compare-and-set (a slow put replacing a newer pointer), lost puts and evictions, planted value entries, the digest check, `max-stale` and `minSnapshot`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | No digest check; no `minSnapshot` check; a pointer stamped when its put lands                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `specs/export-log.spock`         | One shard's change log shared by shipping to R2 (the alarm's, flushLog's, a snapshot's), the opt-in export to a pipeline stream and trimming, with writes during every await, failed and cut-short puts and sends, the backlog cap (only while the stream fails), the binding added and removed between alarm runs, slot-move imports, a restored copy settled by a cluster restore and promoted: every record in R2 before it leaves the log; the cursor never moves back nor past a record not sent, logged as skipped or imported; an import is never sent, and never counts towards the cap; the stream misses only skipped ranges, imports and what R2 had before the export was turned on; nothing is skipped until a send has failed (`skips_after_failure`); the alarm ends, and R2 and the stream catch up | The log trimmed to `shipped_lsn` while the export is on; the cursor advanced before the send; the export turned on after shipping; a promotion that leaves the cursor behind (a false "missing from the log" error, no record lost); an import's records sent again; an import counted in the backlog (the cap skips commits); the cap applied to a stream that takes every send; a promotion that drops the settling's records                                                                                                                                                                           |
| `specs/push.spock`               | The opt-in change push of one slot: writes, slot-move imports, sends that fail or are cut short, the backlog cap, a promotion back to a restore point, and a queue that delivers each message any number of times in any order, to the consumer docs/api.md describes: once everything is delivered the consumer holds exactly the current versions (nothing lost silently, nothing applied twice in effect, nothing a promotion undid kept); an import is never pushed                                                                                                                                                                                                                                                                                                                                             | The cursor moved before the send; a cap that skips without a `gap`; a consumer that ignores `seq`; imports pushed again; a promotion without a `superseded` marker; a marker without the slot's last `seq` (a redelivered undone change applied)                                                                                                                                                                                                                                                                                                                                                          |
| `specs/residency-record.spock`   | The data residency record in KV across two locations with stale reads, a deploy that changes `JURISDICTION` with both versions live, a deployment from before the record, first writes of the record that fail: data created in one jurisdiction only, when the jurisdiction changes only once the record is everywhere                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | A change within KV's propagation window after the first record, or before any request while the first version serves (both create data in two jurisdictions: the documented assumption is needed); no shard map check for a deployment from before the record; a request served after its first write of the record failed with a jurisdiction configured                                                                                                                                                                                                                                                 |
| `specs/lease.spock`              | A lease's grants, renewals, releases and fenced writes by two agents, across expiries, the sweep of an expired lease, a backup and the promotion of the restored copy: a fencing token is never issued twice; a fenced write lands only while its token holds the lease, unexpired; no write, renewal or release by a replaced token is accepted                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | A token counted per lease (reset when its row is released or swept); a fence that does not check the expiry; a promotion without the sequence jump; a promotion that keeps the restored leases                                                                                                                                                                                                                                                                                                                                                                                                            |
| `specs/queue.spock`              | One queue item delivered to two workers: claims, lapsed claims, acks and releases with claim tokens, dead-lettering after the last attempt: acked at most once; an ack or a release accepted only from the claim that holds the item now; no item lost (it ends acked or dead)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | An ack that checks only that the item is there; an ack that hands the item back; a claim that skips an item whose claim lapsed                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `specs/kill-switch.spock`        | A client's writes against a suspension, on the exact path (its gate) and the cached path (the isolate's answer), each checked again by the shard it lands on: the check and the ticket in one step, the hand-over to the shard, the shard's check in the write's transaction, a two-phase part prepared and committed, a ticket given back after the answer, a Worker dying, a ticket lapsing, the drain answering or running out: no write admitted on the exact path once suspended; none passes a shard that holds the suspension; none lands after `drained: true`                                                                                                                                                                                                                                              | The check and the ticket in two steps; a client off the exact path with no shard check; the answer ignoring parts in doubt; the shard's check outside the write's transaction; the ticket given back before the answer; the drain counting before the flag; a lease shorter than a write                                                                                                                                                                                                                                                                                                                  |
| `specs/changeset-approval.spock` | An operator's approval of a change set step by step (review, suspension check, decision, the apply's ticket at the proposer's gate, commit, a commit left to the alarm, which takes a ticket too) against a rejection, the expiry, a write to a staged key, a suspension of the proposer and its hand-over to the shards: never over a later write; refused when the suspension came first; nothing applied on a late approval; nothing lands after `drained: true`; the alarm applies nothing while the proposer is suspended                                                                                                                                                                                                                                                                                      | No suspension check; no version conditions; no expiry check; the apply with no ticket (`approval_races_drain`); the alarm ignoring the suspension (`recovery_ignores_suspension`); a ticket without the shards' check (`ticket_only`) and the shards' check without a ticket (`shard_check_only`)                                                                                                                                                                                                                                                                                                         |
| `specs/branches.spock`           | One key on a branch and on the base: branch writes, base writes and deletes, a proposal (freeze, check, stage, or refuse and reopen), an approval and a rejection, the base read through the branch, a rebase, a drop while open or being proposed: nothing reaches the base but an approved change set; never over a base write the branch did not see, nor one the agent did not see; the change set holds what the branch held when proposed; a staged change set is answered                                                                                                                                                                                                                                                                                                                                    | Branch writes reaching the base (`leak`); a proposal without the base-version check (`stale_merge`); a proposal that does not close the branch first (`unfrozen`); a rewrite that records the base version again (`reset_on_rewrite`); a change set staged for a dropped branch and not answered (`orphan`); a key read absent taken as unchanged while the base is absent again, after a create and a delete (`absent_by_value`)                                                                                                                                                                         |

`npm run rollback` (`scripts/rollback-check.mjs`) checks that a
deploy can be rolled back: it runs the new code's workload, snapshots
every Durable Object (Shard, Directory, Coordinator, Budget) with KV, R2
and the Cache API entries it made, then runs the previous release (by
default the merge base with `origin/main`) on that storage: it reads
everything back, runs every object's alarm, writes, and runs a slice of
its own tests; then the same the other way round. Every Durable Object
RPC the workload made is replayed against the other release's objects
and its answers compared, and a `mixed` phase runs this release's Worker
before objects that lack its new methods, reporting the steps that do
not tolerate them. CI runs it on every pull request (a fast slice, about
50 seconds) and on `main` (the full one), and nightly against each of
the last five merges (`--bases 5`, `.github/workflows/rollback.yml`).
`test/rollback/contract.test.ts` shows it catching a contract step taken
too early (a renamed or dropped column, a dropped table) and breaks each
of the workload's checks once, and `npm run rollback -- --self-test`
shows the whole check failing on one. THREAT-MODEL.md V4 lists what it
does not prove: among them, a change to the full-text tokenizer or FTS
table, since an index one release built is searched by the other as it
is.

`test/routes/cost-budgets.test.ts` counts what each main request path
costs (Durable Object RPCs by class and method, SQL statements per
object class, KV, R2 and Cache API calls) with features off and on, and
fails naming each count that grew past its budget (CONTRIBUTING, "Cost
budgets", says how to raise one).

The property tests (`test/core/properties.test.ts`,
`test/kv/key-order.test.ts`) check the JSON Schema subset against a
reference written in the test, safe patterns against JavaScript's
`RegExp` (and a time bound on the inputs that make `RegExp` backtrack),
the key, prefix, id and path validators against what URLs and UTF-8 can
carry, and `compareKeys` against a Durable Object's SQLite; the inputs
come from fixed seeds, and a failure names its seed, case and input.

Dry runs, attribution and undo add no protocol of their own, so no
model: a dry run is the write's code rolled back (`semguard`
`dry-runs-write-nothing` checks that the `dryRun*` methods only
rehearse), attribution is a column written with each row, and an undo is
reads followed by the conditional commit that `specs/kv-idempotency.spock`
and `specs/kv-commit-expiry.spock` already model.

In `specs/slot-moves.spock` a call sent by a Directory step that crashed
may arrive at any later time, after the calls of the steps that followed,
and a target may stop answering for good. The fences keep every property
then: a late call older than what its shard has seen is refused, so it
cannot strand an aborted move's slot frozen on its source or importing on
its target, put an older live page over the frozen pass (a lost write), or,
two late calls together, reopen and activate a slot on a shard that
released it (two owners); a released slot takes an import only of a newer
move. An abort whose target is gone lets the source serve again, so every
move ends and an aborted slot serves. The models of the code before fences
(`late_import`, `late_freeze`, `late_live_page`, `late_two_calls`,
`target_down`) show the run that breaks each.

The load test writes accounts that can never be removed, so run it only
against a deployment that holds no real data: `npm run dev` locally, or a
separate test deployment. **Never against a deployment that holds real
data.** The runbook ("Load testing") says how to deploy a throwaway copy of
the Worker with empty storage by hand, and how to delete it and its data
afterwards. For any host other than localhost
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

## Code layout

`src/` holds one folder per component. Each folder imports only the ones
before it in this order, so there is no cycle between them: `core/`,
`slots/`, `cluster/`, `ledger/`, `kv/`, `backup/`, `coordinator/`,
`shard/`, `directory/`, `budget/`, `worker/`, `operator/`, `routes/`. `test/` has a
folder of the same name for each, plus `e2e/`, `repo/` and `support/`.

The Worker's entry and the request path, in the order a request meets it:

| File                          | Purpose                                                                   |
| ----------------------------- | ------------------------------------------------------------------------- |
| `src/index.ts`                | Worker entry: routing, request ids, access log, Cron Trigger              |
| `src/env.d.ts`                | Typed Durable Object bindings and optional secrets for `cf workers types` |
| `src/worker/rate-limit.ts`    | Per-client, per-address and per-caller rate limiting                      |
| `src/worker/auth.ts`          | Bearer-token authentication                                               |
| `src/worker/clients.ts`       | Per-client data tokens: create, check, revoke                             |
| `src/worker/oidc.ts`          | Workers OIDC tokens as client credentials                                 |
| `src/worker/oauth.ts`         | OAuth for MCP clients: registrations in KV; codes, grants, tokens in DOs  |
| `src/worker/gate.ts`          | The kill switch and activity log on the request path                      |
| `src/worker/http.ts`          | Responses, error-to-HTTP mapping, bounded bodies                          |
| `src/worker/scope.ts`         | A token's scope: key prefixes, ledger level, account prefixes             |
| `src/worker/dry-run.ts`       | The dry-run header, and which routes have a dry run                       |
| `src/routes/data.ts`          | The data routes behind the guards (`handleData`), and the read-only gate  |
| `src/routes/mcp.ts`           | `POST /mcp`: MCP server whose tools are in-process data-route requests    |
| `src/routes/mcp-tools.ts`     | The MCP tools: each one's schemas, its data-route request, its answer     |
| `src/routes/mcp-tool-kit.ts`  | What a tool is: types, shared argument schemas, the checker, helpers      |
| `src/routes/mcp-resources.ts` | MCP resources, read through the data routes like tools                    |
| `src/routes/mcp-prompts.ts`   | MCP prompts: text recipes that name the tools                             |
| `src/routes/oauth.ts`         | OAuth endpoints and consent page for MCP clients (opt-in)                 |
| `src/routes/kv.ts`            | Key-value routes                                                          |
| `src/routes/batch.ts`         | `POST /batch/get`: keys from any slots in one request                     |
| `src/routes/transactions.ts`  | Multi-key read and commit routes                                          |
| `src/routes/ledger.ts`        | Ledger routes                                                             |
| `src/routes/leases.ts`        | Lease routes, and the fence header of fenced writes                       |
| `src/routes/queues.ts`        | Work queue routes                                                         |
| `src/routes/undo.ts`          | `POST /kv-undo`: keys back to a feed cursor, as one conditional commit    |
| `src/routes/branches.ts`      | `/branches`, and key-value requests on a branch (`/branches/<id>/kv`)     |
| `src/routes/sagas.ts`         | `/sagas`: a saga's plan checked, its budget reserved, handed over         |
| `src/routes/activity.ts`      | `GET /me/activity`: the caller's own activity log                         |
| `src/routes/search.ts`        | `POST /search`: text, semantic and hybrid search, each hit checked        |
| `src/routes/admin.ts`         | Operator routes                                                           |
| `src/routes/backup.ts`        | Backup and restore operator routes                                        |

What the Worker and the Durable Objects share:

| File                        | Purpose                                                         |
| --------------------------- | --------------------------------------------------------------- |
| `src/core/errors.ts`        | Error codes, `Result`, `DomainError`                            |
| `src/core/log.ts`           | Structured JSON logs                                            |
| `src/core/observability.ts` | Trace context and Analytics Engine metrics                      |
| `src/core/retry.ts`         | The one retry policy (backoff, jitter, no overload)             |
| `src/core/validation.ts`    | Limits and validators shared by Worker and shard                |
| `src/core/config.ts`        | Runtime configuration in Workers KV                             |
| `src/core/credentials.ts`   | Whether the credential that started a saga still stands         |
| `src/core/digest.ts`        | SHA-256 fingerprints of requests and values                     |
| `src/core/migrations.ts`    | Numbered, forward-only schema migrations                        |
| `src/core/jurisdiction.ts`  | The `JURISDICTION` setting and how it is read                   |
| `src/core/bucket-owner.ts`  | Which deployment the backup bucket belongs to                   |
| `src/slots/partition.ts`    | Key to slot hashing                                             |
| `src/slots/ownership.ts`    | Per-shard slot ownership states                                 |
| `src/cluster/shard-map.ts`  | Shard map type, validation and rebalance planning               |
| `src/cluster/residency.ts`  | The jurisdiction: every Durable Object stub, the recorded check |
| `src/cluster/router.ts`     | Shard map cache, routing and stale-map retry                    |
| `src/kv/read-cache.ts`      | Cached read path over the Cache API                             |
| `src/kv/large-values.ts`    | Large values in R2: upload, read, discard                       |

The Durable Objects and what runs inside them:

| File                                 | Purpose                                                             |
| ------------------------------------ | ------------------------------------------------------------------- |
| `src/shard/shard.ts`                 | Shard Durable Object: the class bound; alarm, sweeps, export        |
| `src/shard/base.ts`                  | Shard storage, write path and alarm scheduling                      |
| `src/shard/data-rpcs.ts`             | Shard RPCs: key-value, ledger, two-phase commit parts, audits       |
| `src/shard/slot-rpcs.ts`             | Shard RPCs: slot ownership and moves                                |
| `src/shard/placement-rpcs.ts`        | Shard RPCs: a placement's carve of a slot, its scoped import        |
| `src/shard/placement-carve.ts`       | The source side of a carve: tracking, freeze, pages, release, abort |
| `src/shard/backup-rpcs.ts`           | Shard RPCs: backups, restores, restored copies                      |
| `src/shard/promotion-rpcs.ts`        | Shard RPCs: promotion of a restored copy, large values' heirs       |
| `src/shard/coordination-rpcs.ts`     | Shard RPCs: leases and work queues                                  |
| `src/shard/branch-rpcs.ts`           | Shard RPCs: branches of key prefixes                                |
| `src/shard/feed-rpcs.ts`             | Shard RPCs and alarm work of the feeds: search and change push      |
| `src/shard/schema.ts`                | The Shard's schema migrations                                       |
| `src/shard/slot-data.ts`             | Paged export, import and purge of a slot                            |
| `src/shard/slot-moves.ts`            | Move ids and change tracking for live slot copies                   |
| `src/shard/promotion.ts`             | Putting a restored copy into service: shard side                    |
| `src/shard/suspensions.ts`           | The kill switch's suspensions on a shard, checked by every write    |
| `src/kv/kv.ts`                       | Versioned key-value store: commits, snapshots, GC                   |
| `src/kv/txn.ts`                      | Participant side of multi-slot key-value transactions               |
| `src/kv/keyed.ts`                    | The slot's sequence and idempotency records for keyed writes        |
| `src/kv/leases.ts`                   | Leases with fencing tokens, and the fence check                     |
| `src/kv/queues.ts`                   | Work queues: enqueue, claim, ack, release, dead items               |
| `src/kv/branches.ts`                 | Branches: copy-on-write overlays of a prefix, merged reads, expiry  |
| `src/ledger/ledger.ts`               | Double-entry ledger logic and audit                                 |
| `src/ledger/holds.ts`                | Participant side of transfers: prepare, commit, abort               |
| `src/backup/changelog.ts`            | Trigger-based change log, replay, digests                           |
| `src/backup/backup.ts`               | Log shipping, snapshots and restore with R2                         |
| `src/backup/export.ts`               | The opt-in export of the change log to a Pipelines stream           |
| `src/backup/feeds.ts`                | The feed settings: indexed and pushed prefixes                      |
| `src/backup/search-index.ts`         | The FTS5 search index, its vectors queue, and the hits' check       |
| `src/backup/push.ts`                 | The change push to a queue: messages, cursor, gaps, markers         |
| `src/backup/feed-bindings.ts`        | The feeds' bindings (Workers AI, Vectorize, the queue)              |
| `src/coordinator/coordinator.ts`     | Coordinator Durable Object: the class bound, its schema, the alarm  |
| `src/coordinator/transfers.ts`       | Coordinator: two-phase commit of transfers, and its recovery        |
| `src/coordinator/approvals.ts`       | Coordinator: transfers waiting for an operator's approval           |
| `src/coordinator/kv-commits.ts`      | Two-phase commit of multi-slot key-value transactions               |
| `src/coordinator/sagas.ts`           | Sagas: steps run to completion or compensated, by the alarm         |
| `src/coordinator/saga-types.ts`      | Sagas: the plan, the states, the views and the limits               |
| `src/coordinator/saga-store.ts`      | Sagas: their tables, rows and bookkeeping writes                    |
| `src/coordinator/saga-sends.ts`      | Sagas: a step or compensation sent through the client's gate        |
| `src/coordinator/changesets.ts`      | Change sets, and the client's gate for the coordinator's writes     |
| `src/directory/directory.ts`         | Directory Durable Object: the alarm, the orphan sweep               |
| `src/directory/store.ts`             | Directory base class: tables, the map, KV publish, shard calls      |
| `src/directory/moves.ts`             | Directory: rebalancing and the slot-move state machine              |
| `src/directory/promotions.ts`        | Directory: putting restored copies into service                     |
| `src/directory/placements.ts`        | Directory: tenant placements and their migrations                   |
| `src/directory/feeds.ts`             | Directory: the feed settings, handed to every shard                 |
| `src/directory/suspensions.ts`       | Directory: client suspensions, handed to every shard                |
| `src/directory/suspensions-store.ts` | The Directory's tables of client suspensions                        |
| `src/directory/orphan-sweep.ts`      | Trashing R2 objects no version references                           |
| `src/operator/cluster-restore.ts`    | Cluster-wide consistent restore and its promotion                   |
| `src/operator/restore-keys.ts`       | Copying single keys back from a restored copy                       |
| `src/operator/audit.ts`              | Cluster-wide invariant checker                                      |

Around the code:

| Path                           | Purpose                                                                           |
| ------------------------------ | --------------------------------------------------------------------------------- |
| `client/`                      | The TypeScript client, published to npm by `client.yml`                           |
| `examples/queue-consumer/`     | A Worker that consumes the change push into D1, exactly once in effect            |
| `test/`                        | The vitest suite, run inside workerd                                              |
| `specs/`                       | spock models of the protocols; `specs/proofs/`, the proofs too slow for the check |
| `.semguard/rules/`             | semguard rules, one per security invariant; `.semguard/fixture` their tests       |
| `scripts/tool.sh`              | Fetches the pinned, checksummed semguard and spock binaries                       |
| `scripts/semguard.sh`          | Runs semguard as the check does (`check`), or with any arguments                  |
| `scripts/semguard-fixture.mjs` | Checks that the rules still catch the fixture's examples                          |
| `scripts/spock.sh`             | Runs spock over `specs/` as the check does, or with any arguments                 |
| `scripts/build-docs.mjs`       | Builds the documentation site into `site/` and checks every link                  |
| `scripts/smoke.mjs`            | Smoke test against a deployed Worker (`--read-only` writes nothing)               |
| `scripts/load.mjs`             | Load test with invariant verification (`LOAD_CONFIRM` for a non-local host)       |
| `scripts/readme-tour.mjs`      | Runs the README's commands and checks them (`TOUR_CONFIRM` for a non-local host)  |
| `scripts/restore-drill.mjs`    | Restores every shard from R2 into scratch copies and compares digests             |
| `scripts/latency-check.mjs`    | Latency and 5xx check over Analytics Engine, run by hand                          |
| `docs/runbook.md`              | Operating instructions                                                            |

## Roadmap

Built in eleven steps, each ending with the full gate passing:

| Step | Scope                                                            | State |
| ---- | ---------------------------------------------------------------- | ----- |
| 1-2  | Worker, one SQLite shard, key-value API                          | done  |
| 3    | Double-entry ledger, idempotency, migrations                     | done  |
| 4    | CI, authentication, a production deployment                      | done  |
| 5    | Sharding, shard map, rebalancing                                 | done  |
| 6    | Cross-shard transactions (two-phase commit)                      | done  |
| 7    | Versions, conditional writes, transactions, MVCC                 | done  |
| 8    | Cached read path, read-your-writes, runtime config               | done  |
| 9    | Change log and snapshots in R2, restore, PITR                    | done  |
| 10   | Fault injection, invariant and linearizability checks, load test | done  |
| 11   | Tracing, metrics, rate limiting, runbook                         | done  |

Operating instructions are in [the runbook](runbook.md), which
also lists what could only be verified locally and still needs to be
confirmed on the first real deploy.
