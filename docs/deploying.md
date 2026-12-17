# Developing and deploying

How to work on stratadb locally, what CI checks, and how to deploy it to
your own Cloudflare account by hand.

## Develop

Requires Node.js 22.19 or newer (CI uses the version in `.nvmrc`).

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
`wrangler.jsonc`, run `npm run types` to regenerate
`worker-configuration.d.ts` (never edit that file by hand).

`npm run check` runs, in order: `wrangler types --check`, `tsc` (the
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
`.nvmrc`) and **oldest-node** (the same check on Node.js 22.19, the oldest
that `package.json` allows). Both run on GitHub-hosted runners with a
read-only `GITHUB_TOKEN`.

`.github/workflows/client.yml` publishes the TypeScript client
(`@wonbyte/stratadb-client`) when a push to `main` changes `client/` and its
version is not on npm yet: the check first, then `npm publish` with
provenance from the `npm` environment. npm authenticates the job by trusted
publishing (OIDC), so no npm token is stored anywhere. One-time setup:

- a repository environment named `npm`, with its deployment branches limited
  to `main`, so no other branch can enter it;
- on npmjs.com, the package's trusted publisher set to this repository,
  workflow `client.yml`, environment `npm`.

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
Wrangler from `wrangler.jsonc` as it is: the file local development and
the tests use is also the deployment's configuration, and nothing in it
belongs to an account. stratadb runs on any Cloudflare account with R2
enabled (Workers Paid is recommended for production: higher request, CPU
and storage limits).

**The short way.** After choosing the names (step 3), `npm run setup`
checks Node.js, `wrangler.jsonc` and that Wrangler is logged in, writes
two new random tokens to `~/stratadb.secrets` (mode 600; another path
with `npm run setup -- --secrets-file <path>`) and prints the deploy
command and what to do after. It never deploys, never prints a token and
never replaces a secrets file that exists. The steps below are what it
checks and prints, in full.

1. **Enable R2** once in the Cloudflare dashboard (R2 Object Storage)
   before the first bucket can be created. Without it the deploy fails.
2. **Log in.** `npx wrangler login`, or export `CLOUDFLARE_API_TOKEN` (a
   token from the "Edit Cloudflare Workers" template; for a custom domain
   it must also edit Workers Routes and DNS on that zone) and
   `CLOUDFLARE_ACCOUNT_ID`.
3. **Choose the names** in `wrangler.jsonc`. The defaults work for a first
   try; for a deployment you keep, look at each:
   - `name` and `vars.DEPLOYMENT`: the Worker's name, unique in the
     account. Keep the two equal: `DEPLOYMENT` namespaces the read cache.
     A different name is a different deployment, with its own Durable
     Object data and KV namespaces, but not its own bucket, dataset or
     rate limits: those are the names below, and a second deployment in
     the same account must change each of them too.
   - `r2_buckets[0].bucket_name`: the bucket for change logs, snapshots
     and large values. The first deploy creates it if it does not exist
     (or `npx wrangler r2 bucket create <name>` beforehand). One bucket
     per deployment: the first deployment to write claims it (an object
     `stratadb/deployment` holding its `DEPLOYMENT`), and another one
     given the same bucket fails every backup and large-value write
     (logged as `BucketOwnedElsewhere`) rather than overwrite the first
     one's backups or sweep its large values.
   - `kv_namespaces`: without an `id` the first deploy creates both
     namespaces and later deploys find them through the Worker. To bind
     namespaces you created yourself (with `npx wrangler kv namespace
create`), add each one's `"id"`, so a deleted and re-created Worker
     still binds the same ones.
   - `analytics_engine_datasets[0].dataset`: the request metrics dataset,
     created on the first write.
   - `ratelimits`: `simple.limit` is requests per minute per client, and
     failed authentications per minute per address (an IPv6 address by
     its /48) (`RATE_LIMITER`), and service-binding calls per minute per
     caller name (`CALLER_RATE_LIMITER`, 6,000; size it at a few times
     your busiest caller's busiest minute; the tests raise it in
     `vitest.config.ts`). The caller name is whatever the calling Worker
     sends in `x-stratadb-caller`, so this limit catches runaway loops,
     not a caller that changes its name. A `namespace_id` is a positive
     integer no other Worker on the account uses: two Workers with the same
     id share one counter.
   - For a custom domain, add a `routes` entry with your host as `pattern`
     and `"custom_domain": true`, and set `"workers_dev": false`. On
     `workers.dev` everything works but the read cache: the Cache API
     stores nothing there, so every read goes to a shard.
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
   npx wrangler deploy --dry-run
   ```

5. **Deploy with both secrets.** `API_TOKEN` (for applications) and
   `ADMIN_TOKEN` (for operators, on `/admin`) are required
   (`secrets.required` in `wrangler.jsonc`) and must be different values:
   if a data token (`API_TOKEN` or `API_TOKEN_NEXT`) equals an admin token
   (`ADMIN_TOKEN` or `ADMIN_TOKEN_NEXT`), every request answers 503 and the
   Worker logs why. The first deploy uploads them
   with the code, so a new Worker is never live without its tokens:

   ```sh
   umask 077
   printf 'API_TOKEN=%s\nADMIN_TOKEN=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > ~/stratadb.secrets
   npx wrangler deploy --secrets-file ~/stratadb.secrets
   ```

   Keep both values in a password manager and delete the file. Secrets stay
   on the Worker, so later deploys are a plain `npx wrangler deploy`. To set
   or change one on a Worker that exists, use
   `npx wrangler secret put API_TOKEN` (or `ADMIN_TOKEN`), which prompts
   for the value.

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
   "Backup and restore". Its commands use the names in `wrangler.jsonc`
   (the Worker `stratadb`, the dataset `stratadb_requests`) and `$URL` for
   your deployment's address; replace them if you changed them.

Nothing in this repository exercises a new version on Cloudflare before a
deployment with real data gets it: the gate runs the whole test suite
inside the real Workers runtime, and whoever deploys is the last check. A
throwaway deployment (its own Worker name, bucket and namespaces) is the
place for the full smoke test, the load test and the README tour.

### With the Deploy to Cloudflare button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/wonbyte/stratadb)

The button copies this repository into your GitHub or GitLab account,
creates the Durable Objects, the KV namespaces and the R2 bucket named in
`wrangler.jsonc`, and deploys with Workers Builds, which then deploys every
push to your copy's main branch. Its form lets you rename the Worker and
the resources, and asks for the two secrets:

- **Replace both example tokens** with new random values
  (`openssl rand -hex 32`, two different ones). The form offers the
  values from `.dev.vars.example`, which are public: a deployment holding
  one answers every request with 503 (`authentication is misconfigured`,
  and the log says which), so it is never open to anyone who read them.
  To fix one, set a new value with `npx wrangler secret put API_TOKEN` (or
  `ADMIN_TOKEN`) and `--name <worker>`.
- **If you renamed the Worker**, set `vars.DEPLOYMENT` in your copy's
  `wrangler.jsonc` to the same name and push: it namespaces the read cache.
- R2 must be enabled on the account first, as for a deploy by hand.

Then check it as in step 6 above, and read "After the first deploy". Your
copy's `client.yml` never publishes: its job runs only in this repository.

### Workers Logs

`wrangler.jsonc` keeps the Worker's own log lines (its structured JSON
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
operator who deployed one should deploy again (`npx wrangler deploy`).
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
   versions, account balances and ledger entries to a table each. Use a
   stream of its own for each deployment.
2. Add the binding to `wrangler.jsonc` (it has the line, commented out)
   with the stream's id, and deploy:

   ```jsonc
   "pipelines": [{ "binding": "EXPORT", "stream": "<STREAM_ID>" }],
   ```

   Each shard turns the export on in its next alarm run and starts with
   the changes not yet shipped to R2; changes from before that are in the
   R2 backups, not in the stream. Remove the binding and deploy to turn it
   off: each shard then stops keeping its log for the export.

3. Costs. Ingress into a stream is free. A pipeline's SQL is billed as a
   transform, about $0.04 per GB, and delivery to a sink about $0.03 per
   GB as JSON and $0.06 per GB as Parquet or Iceberg, each beyond the 50 GB
   a month included with Workers Paid (1 GB on Workers Free); R2 storage
   and operations are billed as usual. A key-value record repeats its
   value and adds about 200 bytes; changing a key exports the new version
   and, when the old one is marked superseded, that one again (dropped as a
   duplicate when you query). So budget about twice the bytes written, as
   for the backups. Check
   [Pipelines pricing](https://developers.cloudflare.com/basin-pipelines/platform/pricing/)
   for the current figures.
4. Query. Records arrive at least once, so drop duplicates by each
   table's natural key. The examples name the tables `kv_versions`,
   `accounts` and `entries` in a namespace `stratadb`; use the names your
   sinks write to. A key's history:

   ```sql
   SELECT DISTINCT key, seq, op, value, committed_at
   FROM stratadb.kv_versions
   WHERE key = 'user:42'
   ORDER BY seq;
   ```

   An account's balance over time (one row per version):

   ```sql
   SELECT DISTINCT account_id, version, balance, committed_at
   FROM stratadb.accounts
   WHERE account_id = 'alice'
   ORDER BY version;
   ```

   Money moved per day:

   ```sql
   SELECT date_trunc('day', committed_at) AS day,
          sum(amount) AS credited
   FROM (SELECT DISTINCT account_id, version, amount, committed_at
         FROM stratadb.entries)
   WHERE amount > 0
   GROUP BY 1
   ORDER BY 1;
   ```

What a record holds, every field of which is in the stream schema:

| Field                                                                                     | In        | Meaning                                                                                             |
| ----------------------------------------------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------- |
| `v`                                                                                       | all       | The schema version, 1. A breaking change gets a new number.                                         |
| `shard`, `lsn`                                                                            | all       | The shard that logged the change and its log sequence number: one change.                           |
| `at`                                                                                      | all       | When the change committed, in milliseconds since the epoch.                                         |
| `tbl`                                                                                     | all       | `kv_versions`, `accounts` or `entries`.                                                             |
| `op`                                                                                      | all       | `put`, or `del` for a key-value delete (a version without a value).                                 |
| `key`, `seq`, `slot`, `value`, `written_at`, `expires_at`, `blob`                         | key-value | A key's version: `seq` orders a key's versions; `value` is null for a delete and for a large value. |
| `account_id`, `slot`, `kind`, `balance`, `version`                                        | accounts  | An account's balance after its `version`-th entry (0: created).                                     |
| `account_id`, `version`, `slot`, `transfer_id`, `counterparty`, `amount`, `balance_after` | entries   | One ledger entry; `amount` is signed, in minor units.                                               |

Not exported: internal state (slot ownership, idempotency records, locks
and parts of transactions in progress, holds of transfers not yet
decided), the removal of old versions by garbage collection or of a slot's
rows after it moved, and the content of large values (stored in R2; the
record says `blob: true` but not the object's name). A slot that moves to
another shard is exported again by the shard it moved to, with the same
natural keys. The exported data leaves the shards for the stream and the
bucket you chose: whoever can read them reads keys, values and ledger
entries (THREAT-MODEL.md, A7).

`GET /admin/shards/<name>/backup` reports `exportActive`, `exportedLsn`
and `exportPendingRecords` for a shard; the runbook's "Backup and restore"
says what to do when the export falls behind.

### Tokens

The Worker's secrets are the single source of truth for both tokens.
Changing one cuts off every client that still uses the old value, so
rotate without downtime, by hand with Wrangler:

1. `npx wrangler secret put API_TOKEN_NEXT` with the new value; both are
   now accepted (`ADMIN_TOKEN_NEXT` for the admin token).
2. Move every client to the new value.
3. `npx wrangler secret put API_TOKEN` with the new value, then
   `npx wrangler secret delete API_TOKEN_NEXT`.

Add `--name <worker>` to each command when you run it outside this
repository or for a Worker named differently from `wrangler.jsonc`.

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

- Always deploy with `wrangler deploy`. The configuration
  declares Durable Object classes in `exports`, so `wrangler versions upload`
  and gradual rollouts are rejected by Cloudflare.
- A rollback cannot cross a deploy that changed the `exports` block. Treat
  such deploys as one-way and ship them on their own.
- Schema and RPC changes must work with the previous code version (expand
  first, contract in a later deploy), because a rollback runs old code
  against new data.
- A deploy to a deployment that holds real data ends with the read-only
  smoke test (`node scripts/smoke.mjs --read-only`) and nothing else. The
  full smoke test, the load test and the README tour write data: never run
  them against a deployment that holds real data.
