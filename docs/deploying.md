# Developing and deploying

How to work on stratadb locally, what CI checks, and how to deploy it to
your own Cloudflare account by hand.

## Develop

Requires Node.js 22.23 or newer (CI uses the version in `.nvmrc`).

```sh
npm ci
npm run check                    # types, formatting, docs, semguard, spock, tests
npm run dev                      # local Worker on http://localhost:8787
```

No dependency's install script runs: `.npmrc` sets `ignore-scripts=true`
for every `npm ci` and `npm install` in this repository, CI included. None
is needed (esbuild and workerd get their binaries from optional platform
packages). If a new dependency needs its script, review it and run it by
name, `npm rebuild <package> --ignore-scripts=false`, rather than turning
scripts back on.

`npm run check` is the gate: it must pass before every commit. After changing
`cloudflare.config.ts`, run `npm run types` to regenerate
`.cloudflare/types/index.d.ts`, the `Env` type inferred from it. The file
is generated and not committed: `npm run check` regenerates it first, so
never edit it by hand.

`npm run check` runs, in order: `cf workers types`, `tsc` (the
Worker, the tests, the client), `prettier --check`, the docs build,
`npm run semguard` (the security rules in `.semguard/rules`, see
[CONTRIBUTING](../CONTRIBUTING.md#security-rules)), `npm run spock` and,
last, the test suite inside workerd (`vitest run`).

[spock](https://spock.leostera.dev) explores every behavior of the models in `specs/` (see
[How it is verified](architecture.md#how-it-is-verified)) and compares each
with what it expects, models of known bugs included. The binary is a pinned
release that `scripts/tool.sh` fetches into `node_modules/.cache`. To check
one model, or see a model of a bug fail with its shortest behavior:

```sh
scripts/spock.sh check specs/transfer.spock --model fixed
scripts/spock.sh check specs/transfer.spock --model no_attempts --ignore-expect
```

## Continuous integration

GitHub Actions builds and tests stratadb and publishes the client; it
never deploys. `.github/workflows/ci.yml` runs on every pull request and
every push to `main`: **check** (`npm run check`, on the Node.js of
`.nvmrc`) and **oldest-node** (the same check on Node.js 22.23, the oldest
that `package.json` allows), and **rollback** (`npm run rollback`: the
previous release, the pull request's base or the commit before a push,
run on the storage this code wrote and the other way round; a fast slice
of the old release's tests on pull requests, the full one on `main`), and
**compat** (`npm run compat`: this client's tests against the oldest
server it supports). `.github/workflows/rollback.yml` runs the rollback
check nightly (and on demand) against each of the last five merges to
`main`, since a deploy may be rolled back past more than one, and the
client's compatibility check against every fifth merge since the oldest
supported server. `.github/workflows/proofs.yml` runs the proofs too slow
for the check (`npm run proofs`) when a spec changes.
All run on GitHub-hosted runners with a read-only `GITHUB_TOKEN`, actions
pinned by commit and no secret; `test/repo/repo-config.test.ts` checks
that they stay so.

`.github/workflows/client.yml` publishes the TypeScript client
(`@wonbyte/stratadb-client`) when a push to `main` changes `client/` and its
version is not on npm yet: the check first, then `npm publish` with
provenance from the `npm` environment. npm authenticates the job by trusted
publishing (OIDC), so no npm token is stored anywhere. One-time setup:

- a repository environment named `npm`, with its deployment branches limited
  to `main`, so no other branch can enter it;
- on npmjs.com, the package's trusted publisher set to this repository,
  workflow `client.yml`, environment `npm`;
- on npmjs.com, the package's publishing access set to "Require two-factor
  authentication and disallow tokens". Trusted publishing still works, and
  no npm token, including one made to bypass two-factor authentication,
  can publish the client. The `npm notice` about such tokens that
  `npm publish` prints then does not concern this package.

No workflow holds a secret, talks to Cloudflare or deploys.

Dependabot (`.github/dependabot.yml`) opens weekly pull requests for newer
npm packages and GitHub Actions. CI installs them without install scripts
(`.npmrc`), so a bumped package's script never runs; if one stops working
without it, the check fails on that pull request. Protect `main` with a branch rule that
requires the **check** and **oldest-node** checks and a pull request, and
require approval for workflows from fork pull requests (Settings → Actions
→ General).

## Deploy to your own account

Every deployment, this repository's own included, is made by hand with
Cloudflare's `cf` CLI (a pinned dev dependency, run as `npx cf`) from
`cloudflare.config.ts` as it is: the file local development and
the tests use is also the deployment's configuration, and nothing in it
belongs to an account. stratadb runs on any Cloudflare account with R2
enabled (Workers Paid is recommended for production: higher request, CPU
and storage limits).

**The short way.** After choosing the names (step 3), `npm run setup`
checks Node.js, `cloudflare.config.ts` and that `cf` is logged in, writes
two new random tokens to `~/stratadb.secrets` (mode 600; another path
with `npm run setup -- --secrets-file <path>`) and prints the deploy
command and what to do after. It never deploys, never prints a token and
never replaces a secrets file that exists. The steps below are what it
checks and prints, in full.

1. **Enable R2** once in the Cloudflare dashboard (R2 Object Storage)
   before the first bucket can be created. Without it the deploy fails.
2. **Log in.** `npx cf auth login`, or export `CLOUDFLARE_API_TOKEN` (a
   token from the "Edit Cloudflare Workers" template; for a custom domain
   it must also edit Workers Routes and DNS on that zone) and
   `CLOUDFLARE_ACCOUNT_ID`.
3. **Choose the names** in `cloudflare.config.ts`. The defaults work for a first
   try; for a deployment you keep, look at each:
   - `NAME`, the constant at the top: the Worker's name, unique in the
     account. It is `worker.name`, `env.DEPLOYMENT` (which namespaces the
     read cache) and the `worker` of the three Durable Object bindings
     (`SHARD`, `DIRECTORY`, `COORDINATOR`), which name the Worker that
     exports their classes: a binding left naming another Worker would bind
     that Worker's objects and read and write its data. Change the
     constant, not one of its uses; `npm run setup` and the tests fail if
     a binding or `DEPLOYMENT` differs from the name. A different name is a different deployment, with its own Durable
     Object data and KV namespaces, but not its own bucket, dataset or
     rate limits: those are the names below, and a second deployment in
     the same account must change each of them too.
   - `env.BACKUPS` (`bindings.r2({ name })`): the bucket for change logs,
     snapshots and large values. The first deploy creates it if it does
     not exist (or `npx cf r2 buckets create --name <name>` beforehand). One bucket
     per deployment: the first deployment to write claims it (an object
     `stratadb/deployment` holding its `DEPLOYMENT`), and another one
     given the same bucket fails every backup and large-value write
     (logged as `BucketOwnedElsewhere`) rather than overwrite the first
     one's backups or sweep its large values.
   - `env.SHARD_MAP` and `env.CONFIG` (`bindings.kv({})`): without an `id`
     the first deploy creates both namespaces and later deploys find them
     through the Worker. To bind namespaces you created yourself, pass
     each one's `{ id: "<namespace id>" }`, so a deleted and re-created
     Worker still binds the same ones.
   - `env.METRICS`: the request metrics dataset, created on the first
     write.
   - `env.RATE_LIMITER` and `env.CALLER_RATE_LIMITER`: `simple.limit` is requests per minute per client, and
     failed authentications per minute per address (an IPv6 address by
     its /48) (`RATE_LIMITER`), and service-binding calls per minute per
     caller name (`CALLER_RATE_LIMITER`, 6,000; size it at a few times
     your busiest caller's busiest minute; the tests raise it in
     `vitest.config.ts`). The caller name is whatever the calling Worker
     sends in `x-stratadb-caller`, so this limit catches runaway loops,
     not a caller that changes its name. A `namespace` is a positive
     integer no other Worker on the account uses: two Workers with the same
     id share one counter.
   - For a custom domain, add `domains: ["<host>"]` to `worker` and set
     `workersDev: false`. On
     `workers.dev` everything works but the read cache: the Cache API
     stores nothing there, so every read goes to a shard.
   - `env.JURISDICTION`: empty (no jurisdiction) unless the data must
     stay in one; see [Data residency](#data-residency) before the first
     deploy, since it cannot be changed once the deployment holds data.
   - Give stratadb a zone of its own. The Cache API is shared by every
     Worker on a zone, so another Worker there could write entries into
     stratadb's read cache. A default read checks every cached value
     against the shard and ignores one that does not match, but a read
     that sends `Cache-Control: max-stale` trusts the cache without asking
     a shard, and could be served such an entry.

   Run `npm run check` after editing the file, and `npm run types` if the
   bindings changed.

4. **Check what will be deployed**, without deploying anything:

   ```sh
   npx cf deploy --dry-run
   ```

   It builds the Worker (with Wrangler's bundler, which `cf` calls) and
   lists every binding, and uploads nothing.

5. **Deploy with both secrets.** `API_TOKEN` (for applications) and
   `ADMIN_TOKEN` (for operators, on `/admin`) are required
   (`bindings.secret()` in `cloudflare.config.ts`) and must be different values:
   if a data token (`API_TOKEN` or `API_TOKEN_NEXT`) equals an admin token
   (`ADMIN_TOKEN` or `ADMIN_TOKEN_NEXT`), every request answers 503 and the
   Worker logs why. The first deploy uploads them
   with the code, so a new Worker is never live without its tokens:

   ```sh
   umask 077
   printf 'API_TOKEN=%s\nADMIN_TOKEN=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > ~/stratadb.secrets
   npx cf deploy --secrets-file ~/stratadb.secrets \
     --durable-objects-code-update-mode deferred \
     --durable-objects-code-update-max-delay 300
   ```

   A variable named `API_TOKEN` or `ADMIN_TOKEN` in the shell's environment
   overrides the file's value, so unset both first (`npm run setup`
   refuses to go on while either is set). Keep both values in a password
   manager and delete the file. Secrets stay on the Worker, so later
   deploys leave out `--secrets-file`; always keep the two code update
   flags ([runbook](runbook.md#deploying)). To set or change one on a
   Worker that exists, use `npx wrangler secret put API_TOKEN --name
stratadb` (or `ADMIN_TOKEN`), which prompts for the value: Wrangler
   stays installed for secrets, live logs and rollbacks, and since it does
   not read `cloudflare.config.ts`, it needs `--name`.

6. **Smoke test it, read-only:**

   ```sh
   curl https://stratadb.<your-subdomain>.workers.dev/health
   SMOKE_URL=https://stratadb.<your-subdomain>.workers.dev \
   SMOKE_API_TOKEN=... SMOKE_ADMIN_TOKEN=... \
     node scripts/smoke.mjs --read-only
   ```

   A new address can take a minute or two to answer reliably: until then
   some requests get a Cloudflare page such as `error code: 1042` instead
   of stratadb's JSON, and the smoke test waits for ten healthy answers in a
   row before it starts. Without `--read-only` the smoke test writes keys
   and ledger accounts: run that only against a deployment that holds no
   real data yet.

After the first deploy:

1. Create a token per application with a scope
   ([API reference](api.md#per-client-tokens-and-scopes)) and keep
   `API_TOKEN` for yourself.
2. Put Cloudflare Access in front of `/admin` if you can.
3. Read the [runbook](runbook.md), at least "Daily checks", "Tokens" and
   "Backup and restore". Its commands use the names in `cloudflare.config.ts`
   (the Worker `stratadb`, the dataset `stratadb_requests`) and `$URL` for
   your deployment's address; replace them if you changed them.

Nothing in this repository exercises a new version on Cloudflare before a
deployment with real data gets it: the gate runs the whole test suite
inside the real Workers runtime, and whoever deploys is the last check. A
throwaway deployment (its own Worker name, bucket and namespaces) is the
place for the full smoke test, the load test and the README tour.

### Workers Builds and the Deploy button

There is no Deploy to Cloudflare button: it and Workers Builds read a
Wrangler configuration file, and stratadb's configuration is
`cloudflare.config.ts`, which only `cf` reads. A copy made with the button
before this change, or any Worker connected to Workers Builds, must change
its deploy command (the Worker's **Settings**, **Build**) to

```sh
npx cf deploy --durable-objects-code-update-mode deferred --durable-objects-code-update-max-delay 300
```

Until it does, its builds fail and deploy nothing: the default
`npx wrangler deploy` finds no configuration it can read. The build
image's default Node.js (24) is one `cf` supports; a copy that pinned an
older one with `NODE_VERSION` needs 22.23 or newer.

### Workers Logs

`cloudflare.config.ts` keeps the Worker's own log lines (its structured JSON
logs) in Workers Logs and turns the platform's invocation logs and traces
off (`observability.logs.invocation_logs` and
`observability.traces.enabled`, both `false`), as well as real-time
Issues (`observability.issues.enabled: false`), and redacts query strings
from any URL still recorded (`observability.redact_query_string`).
Invocation logs are on by default, and each records the request's URL (a
path names a key, an account id, a prefix or a cursor) and its headers;
traces record URLs too, and an issue the context of the invocation that
raised it. None may reach the logs (THREAT-MODEL.md, G1), and a test
fails if a setting is removed.

The platform decides what metadata it attaches to a console line, and
that can change without a change here. After deploying, open one of the
Worker's own lines (a `request` line, say) in the dashboard's Workers
Logs, expand its metadata and check that no field holds the request's
URL, path or headers. If one does, turn the Worker's logs off
(`observability.logs.enabled: false`) until it is understood.

A Worker deployed before this setting still writes invocation logs: an
operator who deployed one should deploy again (`npx cf deploy` with the
code update flags above).
The lines it already wrote stay in Workers Logs for the account's
retention period; deploying does not remove them. Whoever can read the
account's Workers Logs can read them until they expire.

### Export to Basin

stratadb can stream every committed key-value version and every ledger
change to a [Basin Pipelines](https://developers.cloudflare.com/basin-pipelines/)
stream of your own, which writes them as Apache Iceberg tables to an R2
bucket of yours, to query with Basin SQL, DuckDB or Spark. It is off
unless you add the binding: without it nothing is exported, nothing is
kept for it, and it costs nothing.

1. Create a stream, a sink and a pipeline. The quickest way is
   `npx wrangler basin pipelines setup`, which asks for each and can
   create the bucket and its catalog. To create them one by one, give the
   stream the structured schema in
   [docs/export/stream-schema.json](export/stream-schema.json)
   (`npx wrangler basin pipelines streams create stratadb_export --schema-file docs/export/stream-schema.json`),
   create an Iceberg sink per table you want, and a pipeline from
   [docs/export/pipeline.sql](export/pipeline.sql), which routes key-value
   versions, account balances, ledger entries and promotion markers to a
   table each. Use a stream of its own for each deployment. (A stream
   created from the schema before 2026-12-17 lacks the markers' fields
   `promotion`, `source`, `copy` and `restored_lsn`: create a new stream
   from the current schema, or the markers reach the tables without them.)
2. Add the binding to `env` in `cloudflare.config.ts` (it has the line,
   commented out) with the stream's id, and deploy:

   ```ts
   EXPORT: bindings.pipeline({ streamId: "<STREAM_ID>" }),
   ```

   Each shard turns the export on in its next alarm run and starts with
   the changes not yet shipped to R2; changes from before that are in the
   R2 backups, not in the stream. Remove the binding and deploy to turn it
   off: each shard then stops keeping its log for the export. With a
   [data-residency jurisdiction](#data-residency) set, the export is
   refused unless `env.EXPORT_LEAVES_JURISDICTION` (`bindings.text("eu")`) repeats it: the stream
   and its pipeline are not bound to the jurisdiction, and the records
   hold your keys, values and ledger entries.

3. Costs. Ingress into a stream is free. A pipeline's SQL is billed as a
   transform, about $0.04 per GB, and delivery to a sink about $0.03 per
   GB as JSON and $0.06 per GB as Parquet or Iceberg, each beyond the 50 GB
   a month included with Workers Paid (1 GB on Workers Free); R2 storage
   and operations are billed as usual. A key-value record repeats its
   value and adds about 200 bytes, and each version is exported once. So
   budget a little over the bytes written. Check
   [Pipelines pricing](https://developers.cloudflare.com/basin-pipelines/platform/pricing/)
   for the current figures.
4. Query. First drop the history a promotion discarded. Promoting a
   restored copy (runbook, "Putting a restored copy into service") throws
   away what its source committed after the restore point, but the stream
   has those records already, and the copy's new history reuses their
   natural keys (ledger versions carry on from the restore point). So when
   the source gives up a slot to the copy, its stream gets a `superseded`
   record: the source's records of that `slot` (every slot when `slot` is
   null: a cluster promotion) with an LSN above `restored_lsn` and at or
   below the marker's own `lsn` are discarded history. Drop those (the
   examples below do it in `live_*` views); a stream with no promotion in
   it has nothing to drop. Two cases leave no marker, so avoid them while
   the export is on: a promotion run during a deploy that mixes this
   version's Directory with older Shards (finish the deploy first), and a
   cluster promotion (`/admin/cluster-restore/promote`) given copies that
   do not cover every shard of the map (`restore` always makes one per
   shard; only a hand-picked list can miss one). After either, drop the
   source's records past the restore point by hand.

   ```sql
   CREATE VIEW stratadb.live_entries AS
   SELECT e.* FROM stratadb.entries e
   WHERE NOT EXISTS (
     SELECT 1 FROM stratadb.promotions m
     WHERE m.tbl = 'superseded' AND m.shard = e.shard
       AND (m.slot IS NULL OR m.slot = e.slot)
       AND e.lsn > m.restored_lsn AND e.lsn <= m.lsn);
   -- the same for kv_versions and accounts
   ```

   Then, since records arrive at least once, drop duplicates by each
   table's natural key alone: `(key, seq)` for a key-value version,
   `(account_id, version)` for an account or an entry. Not by `shard`,
   `lsn` or `committed_at` (the record's `at`): a copy of the same row can
   carry other ones (an older version of stratadb exported a version again
   when it was superseded, and a moved slot again from its new shard).
   The examples name the tables `kv_versions`, `accounts` and `entries` in
   a namespace `stratadb`, and leave the first step out; use the names
   your sinks write to, and the `live_*` views. A key's history, timed by
   the version's own `written_at`:

   ```sql
   SELECT DISTINCT key, seq, op, value, written_at
   FROM stratadb.kv_versions
   WHERE key = 'user:42'
   ORDER BY seq;
   ```

   An account's balance over time (one row per version, at the first time
   it was logged):

   ```sql
   SELECT account_id, version, balance, min(committed_at) AS committed_at
   FROM stratadb.accounts
   WHERE account_id = 'alice'
   GROUP BY account_id, version, balance
   ORDER BY version;
   ```

   Money moved per day:

   ```sql
   SELECT date_trunc('day', committed_at) AS day,
          sum(amount) AS credited
   FROM (SELECT account_id, version, amount,
                min(committed_at) AS committed_at
         FROM stratadb.entries
         GROUP BY account_id, version, amount)
   WHERE amount > 0
   GROUP BY 1
   ORDER BY 1;
   ```

What a record holds, every field of which is in the stream schema:

| Field                                                                                     | In        | Meaning                                                                                              |
| ----------------------------------------------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------- |
| `v`                                                                                       | all       | The schema version, 1. A breaking change gets a new number.                                          |
| `shard`, `lsn`                                                                            | all       | The shard that logged the change and its log sequence number: one change.                            |
| `at`                                                                                      | all       | When the shard logged the change (its transaction committed), in ms since the epoch. Orders nothing. |
| `tbl`                                                                                     | all       | `kv_versions`, `accounts` or `entries`; `superseded` or `promoted` for a promotion's marker.         |
| `op`                                                                                      | all       | `put`, or `del` for a key-value delete (a version without a value).                                  |
| `key`, `seq`, `slot`, `value`, `written_at`, `expires_at`, `blob`                         | key-value | A key's version: `seq` orders a key's versions; `value` is null for a delete and for a large value.  |
| `account_id`, `slot`, `kind`, `balance`, `version`                                        | accounts  | An account's balance after its `version`-th entry (0: created).                                      |
| `account_id`, `version`, `slot`, `transfer_id`, `counterparty`, `amount`, `balance_after` | entries   | One ledger entry; `amount` is signed, in minor units.                                                |
| `promotion`, `source`, `copy`, `restored_lsn`, `slot`                                     | markers   | A promotion: the copy restored from `source` at `restored_lsn` took over `slot` (null: every slot).  |

Not exported: internal state (slot ownership, idempotency records, locks
and parts of transactions in progress, holds of transfers not yet
decided), the removal of old versions by garbage collection or of a slot's
rows after it moved, the marking of a version as superseded (the version
itself is exported once, when it is written), and the content of large
values (stored in R2; the record says `blob: true` but not the object's
name). A slot that moves to another shard is not exported again by the
shard it moved to: its rows were exported by the shard that committed
them, and its new shard exports only what it commits from then on. (A
move made while the export was off there, or by a server from before
2026-12-17, is exported again, under the same natural keys.) The exported data leaves the shards for the stream and the
bucket you chose: whoever can read them reads keys, values and ledger
entries (THREAT-MODEL.md, A7).

A promoted copy exports what a cluster restore's settling changed on it
(holds and transaction parts committed at the cut) before its own
commits: its source never exported those as committed.

Each alarm run exports up to twice what it ships to R2 and, with records
left, runs again at once, so a stream that takes every send keeps up with
the busiest shard. Only while sends keep failing does a shard give up the
records the stream has not taken (past 200,000 records or 256 MiB that R2
already has), so that a broken stream cannot fill its storage.
`GET /admin/shards/<name>/backup` reports `exportActive`, `exportedLsn`
and `exportPendingRecords` for a shard; the runbook's "Backup and restore"
says what to do when the export falls behind.

### Enable search

`POST /search` ([Search](api.md#search)) finds keys by the words in their
values, and, with two optional bindings, by meaning. Nothing is indexed
until you index a prefix, and a deployment that indexes nothing does no
extra work and creates nothing.

1. Text search needs nothing created. Index a prefix with the admin
   token, choosing what to index (the whole value, or JSON fields):

   ```sh
   curl -X PUT "$STRATADB/admin/search/tickets/" \
     -H "authorization: Bearer $ADMIN_TOKEN" \
     -d '{ "text": ["title", "body"] }'
   ```

   Each shard keeps its index in its own SQLite database (an FTS5 table)
   and builds it from its alarm: first from the keys already there, then
   from each change, about a second behind. It costs what that storage
   and those rows cost in Durable Objects
   ([Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)):
   the index (the text itself is not stored a second time), and a few
   row writes per indexed change. `GET /admin/search` shows each shard's
   progress.

2. Semantic and hybrid search need Workers AI (the embeddings, with
   `@cf/baai/bge-base-en-v1.5`) and a Vectorize index. Create the index
   with that model's dimensions and a metadata index on `key`, which the
   search filters on to stay within a token's scope:

   ```sh
   npx wrangler vectorize create stratadb-search --dimensions 768 --metric cosine
   npx wrangler vectorize create-metadata-index stratadb-search --property-name key --type string
   ```

   Then uncomment the two bindings in `cloudflare.config.ts`, with the
   index's name, and deploy:

   ```ts
   AI: bindings.ai(),
   SEARCH_VECTORS: bindings.vectorize({ name: "stratadb-search" }),
   ```

   and index a prefix with `"embed"` (`{ "text": true, "embed": ["summary"] }`).
   Each shard embeds the indexed text of each changed key (the first
   2,000 characters) and stores one vector per key; it does not embed a
   value whose text did not change. A slot move or a promotion embeds
   the slot's keys again on the shard that takes it (each shard keeps its
   own vectors, and the one that gave the slot up deletes its own). Costs: Workers AI is billed per
   neuron, and Vectorize per vector dimension stored and queried. Check
   [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)
   and [Vectorize pricing](https://developers.cloudflare.com/vectorize/platform/pricing/)
   for the current figures; each search with `semantic` or `hybrid`
   embeds the query once and queries the index once per prefix searched.

3. With a [data-residency jurisdiction](#data-residency) set, the vectors
   are refused unless `env.FEEDS_LEAVE_JURISDICTION`
   (`bindings.text("eu")`) repeats it: Workers AI and Vectorize are not
   bound to the jurisdiction, and the vectors are made from your values.
   Text search stays in the shards and is never refused.

Remove a prefix with `DELETE /admin/search/<prefix>`: its entries are
deleted from the shards (and its vectors, when the bindings are there).

### Enable change push

stratadb can send every committed key-value change under prefixes you
choose to a [Cloudflare Queue](https://developers.cloudflare.com/queues/)
of your own, for agents and services that react to changes
([Change push](api.md#change-push)). It is off unless you add the binding
and a prefix: without both nothing is sent and nothing is kept for it.

1. Create the queue, and a consumer for it (Workers can consume it;
   [examples/queue-consumer](../examples/queue-consumer/README.md) keeps
   an exactly-once copy in D1):

   ```sh
   npx wrangler queues create stratadb-changes
   ```

2. Uncomment the binding in `cloudflare.config.ts` with the queue's name
   and deploy. Name the queue: a queue binding without a name is created
   on deploy.

   ```ts
   CHANGES_QUEUE: bindings.queue({ name: "stratadb-changes" }),
   ```

3. Push a prefix, with values or without (`{ "values": false }` sends
   keys and versions only):

   ```sh
   curl -X PUT "$STRATADB/admin/push/orders/" \
     -H "authorization: Bearer $ADMIN_TOKEN" -d '{}'
   ```

   Each shard pushes the changes committed from then on, from its alarm,
   about a second after they commit. `GET /admin/push` shows each shard's
   cursor and backlog. While the queue refuses sends, a shard keeps the
   changes, up to 200,000 records or 256 MiB, and then skips ahead with a
   `gap` message: watch the metric data points with index `push` and
   outcome `failed` (runbook, "Metrics") and the log line
   `push to the changes queue failed`.

4. Costs: Queues bills per operation (each message written, read and
   deleted; a message is one per change), and the shards keep their
   change log a little longer while the push catches up. Check
   [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/)
   for the current figures. With a [jurisdiction](#data-residency) set,
   the push is refused unless `env.FEEDS_LEAVE_JURISDICTION` repeats it:
   queues are not bound to a jurisdiction.

Remove a prefix with `DELETE /admin/push/<prefix>`; remove the binding
and deploy to turn the push off everywhere.

### Data residency

A deployment can keep its Durable Objects, and so every key, value,
version and ledger entry it stores, in one jurisdiction: `eu` (the
European Union), `us` (the United States) or `fedramp` (FedRAMP-Moderate
data centres). Choose it **before the first deploy**:

1. Set `env.JURISDICTION` in `cloudflare.config.ts`, for example
   `JURISDICTION: bindings.text("eu")`. Every
   Shard, Directory and Coordinator is then created in that jurisdiction
   (`src/cluster/residency.ts`).
2. Give the bucket the same jurisdiction:
   `BACKUPS: bindings.r2({ name: "<bucket>", jurisdiction: "eu" })`. It holds the change logs, the snapshots (the whole
   data) and the large values. A bucket's jurisdiction is fixed when it is
   created, so create a new one in it before deploying
   (`npx cf r2 buckets create --name <name> --cf-r2-jurisdiction eu`, or the
   dashboard's "Specify jurisdiction") rather than reuse one made without.
   R2's FedRAMP jurisdiction is for Enterprise accounts. The Worker cannot
   see the bucket's jurisdiction: this step is yours to check, in the
   dashboard (R2, the bucket's location).
3. Run `npm run types` and `npm run check`, then deploy as above.
   `GET /health` answers `"jurisdiction": "eu"`.

With a jurisdiction set:

- **The read cache is off.** The Cache API keeps its entries, values
  included, in whichever data centre served the read, so every key-value
  read goes to its shard (`x-stratadb-cache: bypass`), whatever
  `cacheEnabled` says.
- **What stays global.** Workers KV takes no jurisdiction: CONFIG holds the
  runtime configuration, the recorded jurisdiction, the OIDC settings and
  one record per client token: its name, the SHA-256 of its token, and its
  scope, whose key prefixes and ledger account prefixes are your
  application's identifiers; SHARD_MAP holds the shard map (slot numbers
  and shard names). Analytics Engine holds a data point per request (route
  name, method, status, duration, client and caller names, data centre)
  and per transfer, and Workers Logs the Worker's log lines, which carry
  no key, value, path or token, and account and transfer ids only as
  hashes (THREAT-MODEL.md, G1). Keep account ids and key prefixes in
  client scopes free of personal data if they must not leave the
  jurisdiction.
- **Data in transit is not covered.** The Worker runs in whichever data
  centre receives a request and handles its values there on their way to
  or from a shard. Keeping processing in a region too takes Cloudflare's
  Regional Services (Data Localization Suite), outside this repository.
- **The export to Basin is refused.** Basin Pipelines makes no promise
  about where a stream or a pipeline keeps or processes records, so a
  shard with a jurisdiction set exports nothing (and logs
  `export refused`) unless you also set `env.EXPORT_LEAVES_JURISDICTION`
  to the same value (`"eu"`), saying that the exported keys, values and
  ledger entries may leave it. See "Export to Basin".
- **`npm run dev` and the tests** run with no jurisdiction: workerd does
  not implement them. Do not set `JURISDICTION` in `.dev.vars`.

On the upgrade of a deployment that holds data and has no record yet,
with no jurisdiction set, every isolate writes the record at once, and
KV refuses most of those writes (about one a second to a key): a request
whose write failed is served anyway, the isolate writes again 30 seconds
later, and the log says `data residency record not written: served,
written again later`. With a jurisdiction set, a failed first write
refuses the request (503 `unavailable`); retry it.

**Do not change it in a new deployment's first minutes either.** The
first request records the jurisdiction in KV, which takes up to a minute
to reach every location and has no compare-and-set. A location that has
not seen the record yet, running a version with a different
`JURISDICTION` (a deploy that changed it, or the rollout of the first
deploy still serving both versions), records its own and creates objects
there: two clusters, one in each jurisdiction
(`specs/residency-record.spock`, models `change_in_window` and
`change_in_rollout`). Choose it once, before the first deploy, and let
the deployment serve requests for a few minutes before any change.

**Changing it later does not move the data.** The same name is a
different object in each jurisdiction, so a deployment whose
`JURISDICTION` changed would find empty objects and start a second, empty
cluster. To prevent that, the jurisdiction a deployment first runs with is
recorded in its CONFIG namespace (the key `residency`; a deployment that
held data before this record existed is taken to have none). While the
configured jurisdiction differs from the recorded one, every request but
`/health` answers 503 `misconfigured`, `/health` answers 503 once the
isolate has seen it, the hourly orphan sweep does not run, the log says
`data residency mismatch: requests refused` once per isolate, and objects
of the earlier jurisdiction hold their alarms (`object outside the
configured jurisdiction: alarm held`) rather than act on the new ones:
they look again every minute for their first 15 minutes outside, then
every hour, so a mistaken deploy reverted within those minutes holds
transfers, moves and backups for about a minute more. An object tells its
jurisdiction from its id (`ctx.id.jurisdiction`, or, where the platform
leaves that out, by comparing its id with the one its name has in the
configured jurisdiction). One that knows neither its jurisdiction nor its
name is not held, and logs `object jurisdiction unknown: alarm not held`
once per isolate: every object here is reached by name, so this is not
expected, but if the log shows it after a change, its alarms may call the
new jurisdiction's objects; deploy the recorded jurisdiction again at
once. An invalid value (anything but empty, `eu`, `us` or `fedramp`) is
refused the same way, and `/health` says so; objects hold their alarms
for a minute at a time while it lasts (`JURISDICTION invalid: alarm
held`). The fix is to deploy again with the
recorded jurisdiction. Only if the record itself is wrong or unreadable
(the log says which), and you know where the data is, set it by hand:
`npx cf kv keys put residency --namespace-id <CONFIG's id> --body '{"jurisdiction":"eu"}'`
(`"none"` for no jurisdiction; `npx cf kv namespaces list` shows the
CONFIG namespace's id); Workers see it within about a minute. Moving a deployment's data to another jurisdiction
means a new deployment there (new Worker name, bucket and namespaces)
and copying the data across through the API; there is no in-place move.

### Tokens

The Worker's secrets are the single source of truth for both tokens.
Changing one cuts off every client that still uses the old value, so
rotate without downtime, by hand with Wrangler (which prompts for a
value, where `cf workers secrets update` takes it on the command line and
leaves it in shell history):

1. `npx wrangler secret put API_TOKEN_NEXT --name stratadb` with the new
   value; both are now accepted (`ADMIN_TOKEN_NEXT` for the admin token).
2. Move every client to the new value.
3. `npx wrangler secret put API_TOKEN --name stratadb` with the new value,
   then `npx wrangler secret delete API_TOKEN_NEXT --name stratadb`. A
   [saga](api.md#sagas) started with the old value compensates at its
   next step.
4. If OAuth is on, revoke the grants made with the old `API_TOKEN`:
   rotating it does not ([OAuth for MCP](api.md#oauth-for-mcp)). A
   rotation because the old value leaked needs this step most:
   `curl -sS -X DELETE https://<host>/admin/oauth/grants/default -H "Authorization: Bearer $ADMIN_TOKEN"`.
   Hosted MCP clients connected with it then connect again with the new
   value.

Wrangler does not read `cloudflare.config.ts`, so `--name` is required;
use your Worker's name if you changed it.

### OAuth for MCP clients

Hosted MCP clients, such as claude.ai custom connectors, connect to
`/mcp` with OAuth rather than a bearer token they are handed
([OAuth for MCP](api.md#oauth-for-mcp), [agents](agents.md#add-stratadb-to-claudeai)).
It is off by default. Turn it on in the runtime configuration; nothing
needs deploying:

```sh
curl -sS https://<host>/admin/config -H "Authorization: Bearer $ADMIN_TOKEN" \
  | jq '.oauthEnabled = true' \
  | curl -sS -X PUT https://<host>/admin/config \
      -H "Authorization: Bearer $ADMIN_TOKEN" \
      -H "content-type: application/json" --data @-
```

It takes effect everywhere within about 90 seconds; setting it back to
`false` refuses every OAuth token as fast. While it is on, seven paths
answer without a token (the metadata under `/.well-known`, and
`/oauth/register`, `/oauth/authorize`, `/oauth/token`, `/oauth/revoke`),
rate limited per address; anyone can register a client (registrations
cost a KV write each and expire in a day unless used), but a token is
only issued after a person types a valid stratadb token on the consent
page. Give the people who will connect agents client tokens scoped to
what those agents need: a grant is never wider than the token that made
it. Codes, grants and token digests are kept in the authorizing
client's Budget Durable Object (registrations and consent forms in KV),
so there is nothing more to create. The metadata names the host the request came in on, so connect
agents through one host (your custom domain, or `workers.dev`): a token
issued on one is refused on the other.

### The docs site

These pages are also published as a static site (`npm run docs` builds
them into `site/`), served by an assets-only Worker described in
`wrangler.docs.jsonc`. Nothing publishes it automatically; to publish it
by hand:

```sh
npm run docs
npx wrangler deploy -c wrangler.docs.jsonc
```

It is served on its `workers.dev` address; change its `name` first if
you like, and add a `routes` entry with `"custom_domain": true` for a host
of your own.

Its pages keep only a short list of whole HTML tags from the Markdown,
and each carries a Content-Security-Policy that runs only the site's own
inline scripts (by hash) and mermaid from jsDelivr. Mermaid's files are
pinned by subresource integrity in an import map; a browser that does not
support import map integrity loads them unchecked (still only from
jsDelivr).

### Rules

- Always deploy with a whole `cf deploy`, with the two code update flags
  ([runbook](runbook.md#deploying)). The configuration declares Durable
  Object classes in `exports`, so version uploads and gradual rollouts are
  rejected by Cloudflare. Never a plain `wrangler deploy`: Wrangler finds
  no configuration of its own here.
- A rollback cannot cross a deploy that changed the `exports` block. Treat
  such deploys as one-way and ship them on their own.
- Schema and RPC changes must work with the previous code version (expand
  first, contract in a later deploy), because a rollback runs old code
  against new data.
- A deploy to a deployment that holds real data ends with the read-only
  smoke test (`node scripts/smoke.mjs --read-only`) and nothing else. The
  full smoke test, the load test and the README tour write data: never run
  them against a deployment that holds real data.
