# Developing and deploying

How to work on stratadb locally, and how it reaches production.

## Develop

Requires Node.js 22.12 or newer (CI uses the version in `.nvmrc`).

```sh
npm ci
npm run check                    # types, formatting and the full test suite
cp .dev.vars.example .dev.vars   # local API token, ignored by git
npm run dev                      # local Worker on http://localhost:8787
```

Dependency install scripts are approved per package and version in
`package.json` (`allowScripts`). After a dependency bump, run
`npm install-scripts ls` and approve `esbuild` and `workerd` again if listed.

`npm run check` is the gate: it must pass before every commit. After changing
`wrangler.jsonc`, run `npm run types` to regenerate
`worker-configuration.d.ts` (never edit that file by hand).

The check ends with `npm run spock`: [spock](https://spock.leostera.dev)
explores every behavior of the models in `specs/` (see
[How it is verified](architecture.md#how-it-is-verified)) and compares each
with what it expects, models of known bugs included. The binary is a pinned
release that `scripts/tool.sh` fetches into `node_modules/.cache`. To check
one model, or see a model of a bug fail with its shortest behavior:

```sh
scripts/spock.sh check specs/transfer.spock --model fixed
scripts/spock.sh check specs/transfer.spock --model no_attempts --ignore-expect
```

## Deploy to your own account

stratadb runs on any Cloudflare account with R2 enabled (Workers Paid is
recommended for production: higher request, CPU and storage limits).
Nothing in the code or in `wrangler.jsonc` is tied to an account: every
value that belongs to one deployment lives in a settings file,
`deploy/<name>.json`, and `scripts/deploy.sh <name>` deploys
`wrangler.jsonc` with those values in place. `deploy/production.json` is
this repository's own production; `deploy/example.json` is the starting
point for yours.

### Try it on workers.dev

The top level of `wrangler.jsonc` deploys as-is: Wrangler creates the KV
namespaces and the R2 bucket on the first deploy.

```sh
npx wrangler login
printf 'API_TOKEN=%s\nADMIN_TOKEN=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > ~/stratadb.secrets
npx wrangler deploy --secrets-file ~/stratadb.secrets
curl https://stratadb.<your-subdomain>.workers.dev/health
```

A new workers.dev address can take a minute or two to answer reliably:
until then some requests get a Cloudflare page such as `error code: 1042`
instead of stratadb's JSON. Wait and try again.

Keep `~/stratadb.secrets` somewhere safe (a password manager) and out of
the repository. On `workers.dev` everything works except the read cache:
the Cache API stores nothing there, so every read goes to a shard.

### A real deployment

1. **Enable R2** once in the Cloudflare dashboard (R2 Object Storage)
   before the first bucket can be created. Without it the deploy fails.
2. **Write the settings.** Copy the example under a name of your own and
   change every value (the fields are described below):

   ```sh
   cp deploy/example.json deploy/mydb.json
   ```

3. **Check what will be deployed**, without deploying anything:

   ```sh
   npx wrangler deploy --dry-run -c "$(node scripts/deploy-config.mjs mydb)" --env mydb
   ```

   It lists every binding with its name; a mistake in the settings stops
   here with the field's name.

4. **Deploy.** Wrangler needs a Cloudflare API token from the "Edit
   Cloudflare Workers" template; for a custom domain it must also edit
   Workers Routes and DNS on that zone. (`npx wrangler login` works too,
   in place of the two `CLOUDFLARE_` variables.)

   ```sh
   export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=...
   export API_TOKEN="$(openssl rand -hex 32)" ADMIN_TOKEN="$(openssl rand -hex 32)"
   scripts/deploy.sh mydb
   curl https://db.example.com/health
   ```

   Keep both tokens in a password manager or your CI's secrets: every
   later deploy uploads them again, and changing one cuts clients off
   (see the rotation steps below).

5. **Optionally pin the KV namespaces.** The first deploy creates them and
   later deploys find them through the deployed Worker. To make every
   deploy bind exactly those namespaces, even if the Worker is deleted and
   created again, copy their ids (`npx wrangler kv namespace list`, titled
   `<worker>-shard-map` and `<worker>-config`) into `kvNamespaceIds`.

The settings file is plain JSON, so its fields are described here:

| Field                            | Required | What                                                                                                                                                                                                            |
| -------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worker`                         | yes      | the Worker's name, unique in the account. It also namespaces the read cache (`DEPLOYMENT`)                                                                                                                      |
| `domain`                         | no       | a host name on a zone in the account, such as `db.example.com`, served as a custom domain and as the only address. Leave it out to serve on `<worker>.<subdomain>.workers.dev`, where the read cache never hits |
| `kvNamespaceIds`                 | no       | `{ "SHARD_MAP": "<id>", "CONFIG": "<id>" }`, either or both. Without an id the first deploy creates the namespace                                                                                               |
| `backupBucket`                   | yes      | the R2 bucket for change logs, snapshots and large values. Created by the first deploy                                                                                                                          |
| `metricsDataset`                 | yes      | the Analytics Engine dataset for request metrics (letters, digits, `_`). Created on the first write                                                                                                             |
| `rateLimits.RATE_LIMITER`        | yes      | `namespaceId`, `limit`: requests per minute per client address                                                                                                                                                  |
| `rateLimits.CALLER_RATE_LIMITER` | yes      | `namespaceId`, `limit`: service-binding calls per minute per caller name (ore's web, queue and cron). Size it at a few times your busiest minute                                                                |

A rate limit's `namespaceId` is a positive integer of your choosing that
no other Worker on the account uses: two Workers with the same id share
one counter, and Cloudflare offers no way to list the ids in use, so pick
numbers unlikely to clash, such as two random six-digit ones (not the
example's). The tokens are never in the
settings file.

Without a `domain`, everything works but the read cache: the Cache API
stores nothing on workers.dev, so every read goes to a shard. Whether a
service-binding caller such as ore gets cache hits on a deployment without
a custom domain has not been checked.

After the first deploy:

1. Create a token per application with a scope
   ([API reference](api.md#per-client-tokens-and-scopes)) and keep
   `API_TOKEN` for yourself.
2. Put Cloudflare Access in front of `/admin` if you can.
3. Read the [runbook](runbook.md), at least "Daily checks", "Tokens" and
   "Backup and restore". Its commands use this repository's production
   names: replace `stratadb-production` and `db.wonbyte.dev` with your
   `worker` and `domain`, and the dataset with your `metricsDataset`
   (`node scripts/latency-check.mjs --deployment=mydb` reads it from your
   settings).

### From a release bundle

Every server release (a tag `vX.Y.Z`) carries
`stratadb-bundles-<tag>.tar.gz`: the Worker built and ready to upload
through the Cloudflare API, for installers that run neither git, npm nor
Wrangler. ore installs stratadb from it: its install site and `ore-cli`'s
API runner (wonbyte/ore, `cli/src/api-install.mjs`) download the
archive, check it, create the KV namespaces and bucket, and upload the
Worker with its secrets, its cron and its custom domain. Installing by
hand with Wrangler, as above, needs none of this.

The archive holds `manifest.json` in ore's format, `ore-bundles/1`
(wonbyte/ore, `cli/src/bundle.mjs`), the Worker's modules under
`stratadb/`, and `SHA256SUMS`:

| Field          | What                                                                                                                                                                                      |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modules`      | each module's name, content type, file, size and SHA-256                                                                                                                                  |
| `metadata`     | Wrangler's upload metadata: the bindings, the compatibility date, the Durable Object classes (`exports`), observability                                                                   |
| `placeholders` | the values each install fills in: `stratadbWorker`, `backupBucket`, `metricsDataset`, `kv.SHARD_MAP`, `kv.CONFIG`, `rateLimit.RATE_LIMITER`, `rateLimit.CALLER_RATE_LIMITER` (`{{name}}`) |
| `secrets`      | `API_TOKEN` and `ADMIN_TOKEN`, by name only: the installer adds their values to the upload, so the Worker is never live without them                                                      |
| `crons`        | the Cron Trigger of `wrangler.jsonc`                                                                                                                                                      |

The rate limits are 600 requests a minute per address and 6000 calls a
minute per caller, as in `deploy/example.json`. A route is not in the
bundle: the installer attaches the custom domain itself, or serves on
workers.dev without one.

An installer checks every file against the manifest before it changes
anything, and should pin the archive's own SHA-256 (ore's install site
takes it in its deploy settings): the manifest's checksums catch a
damaged download, the pinned one a replaced archive. `SHA256SUMS` lists
the same checksums for people.

To build one yourself, from a checkout of the tag:

```sh
node scripts/release-bundle.mjs --version v1.2.3 --out dist/bundles --archive stratadb-bundles-v1.2.3.tar.gz
```

It renders `wrangler.jsonc` for a made-up deployment whose every name is
a sentinel, has `wrangler deploy --dry-run --outfile` write what it would
upload (nothing is sent, no account or token is used), and turns each
sentinel into its placeholder; a sentinel left anywhere else stops it.
The output depends only on the sources, so building the same tag again
gives the same files and the same archive. ore's own builder
(`scripts/release-bundles.mjs --stratadb <checkout>` in ore) makes the
same bundle, which `scripts/release-bundle.test.mjs` checks against a
fixture it made.

## Deploying

The rest of this page describes the repository's own deployment.

There is one deployment, `production` (`deploy/production.json`): the
Worker `stratadb-production` on the custom domain `db.wonbyte.dev`, with its
own Durable Object data, KV namespaces (pinned by id) and R2 bucket. The
top level of `wrangler.jsonc` is only for local development and tests;
`deploy/loadtest.json` is the load test's throwaway deployment.
`npm run check` proves that both deploy exactly what the `env` block of
`wrangler.jsonc` deployed before the settings files replaced it
(`scripts/deploy-config.test.mjs`).

The repository lives on ore (<https://git.wonbyte.dev/wonbyte/stratadb>),
and its pipeline is `.ore/ci.json`. Every push runs:

1. **install** (`npm ci`, cached on `package-lock.json`), then **check**
   (`npm run check`) and **oldest-node** (the same check on the step
   image's Node.js 22, from a fresh checkout).

A push to `main`, which lands through ore's merge queue, also runs:

2. **deploy**: deploys `production`, then a read-only smoke test
   (`scripts/smoke.mjs --read-only`) against `https://db.wonbyte.dev`.
3. **docs**: builds and deploys the docs site.
4. **client**: publishes `@wonbyte/stratadb-client` unless its version is
   out already (`scripts/ore/publish-client.sh`).

A server release tag (`vX.Y.Z`, on a commit of `main`) runs install,
check and oldest-node, then:

5. **bundles**: `node scripts/release-bundle.mjs --out dist/bundles`
   builds the release bundle (above). It is a release step with no
   secrets, and deploys nothing: when the run passes, ore attaches its
   outputs to the tag's release as `stratadb-bundles-<tag>.tar.gz`
   (making the release if there is none). The pipeline runs for every tag
   (ore's tag patterns are a name, a `prefix/*` or `*`, so `v*` cannot be
   written); a tag that is not a server release tag fails the step instead
   of publishing a bundle under the wrong name. The client is not tagged:
   it is published from `main` by its version.

The monitors and drills are steps with schedules of their own (UTC), so
they run on the head of `main` with the secrets they need:

| Step            | When            | What                                                            |
| --------------- | --------------- | --------------------------------------------------------------- |
| `latency`       | hourly at :41   | `scripts/latency-check.mjs` (runbook)                           |
| `restore-drill` | the 3rd, 04:17  | `scripts/restore-drill.mjs` against production                  |
| `load-test`     | Mondays, 05:23  | `scripts/ore/load-test.sh`, a throwaway Worker                  |
| `deploy-guide`  | the 14th, 06:37 | `scripts/ore/deploy-guide.sh`, this guide's steps               |
| `deps`          | Mondays, 07:29  | `scripts/deps-update.mjs`, a pull request of newer npm releases |

There is no staging environment, so nothing exercises a new version on
Cloudflare before production gets it. The gate runs the whole test suite
inside the real Workers runtime, and the merge queue tests each pull
request on top of `main` before it lands.

### One-time setup

On ore, in the repository's **Settings**:

- A branch rule for `main` with required role **admin**. ore hands
  repository secrets only to runs for refs a rule restricts to admins, so
  a branch anyone else can push to never sees them.
- These CI secrets:

| Name                    | Value                                                   |
| ----------------------- | ------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`  | token from the "Edit Cloudflare Workers" template       |
| `CLOUDFLARE_ACCOUNT_ID` | the Cloudflare account id (not a secret)                |
| `API_TOKEN`             | `openssl rand -hex 32` (for applications)               |
| `ADMIN_TOKEN`           | a different `openssl rand -hex 32` (for operators)      |
| `ANALYTICS_API_TOKEN`   | token with only "Account Analytics: Read"               |
| `NPM_TOKEN`             | npm token that may publish `@wonbyte/stratadb-client`   |
| `DEPS_TOKEN`            | ore personal access token with write on this repository |

A run whose steps name a secret that is not set does not start, and says
which one is missing.

- A tag rule for `*` with required role **admin**, moves and deletes not
  allowed. Only admins then create release tags, and a tag, once its
  bundle is published, keeps naming the commit it was built from. Tag
  runs are eligible for secrets under that rule, but no step that runs for
  a tag names one (`scripts/release-bundle.test.mjs` checks the pipeline).

Production is served on a custom domain, `db.wonbyte.dev`, because the
Cache API is a no-op on `workers.dev` addresses: the read cache would never
hit there. Creating the domain on deploy needs a token that may also edit
Workers Routes and DNS on the `wonbyte.dev` zone.

The deploy uploads both tokens to the Worker, so the ore CI secrets are
the single source of truth. Changing one cuts off every client
that still uses the old value, so rotate without downtime:

1. `wrangler secret put API_TOKEN_NEXT --name stratadb-production` with the new value;
   both are now accepted (`ADMIN_TOKEN_NEXT` for the admin token).
2. Move every client (ore's `STRATADB_TOKEN`, say) to the new value.
3. Set the new value as the `API_TOKEN` CI secret, start a new CI run of
   `main`, then `wrangler secret delete API_TOKEN_NEXT --name stratadb-production`.

The deploy refuses to run if either token is missing or if they are the
same.

### Rules

- Always deploy with `wrangler deploy` (the pipeline does). The configuration
  declares Durable Object classes in `exports`, so `wrangler versions upload`
  and gradual rollouts are rejected by Cloudflare.
- A rollback cannot cross a deploy that changed the `exports` block. Treat
  such deploys as one-way and ship them on their own.
- Schema and RPC changes must work with the previous code version (expand
  first, contract in a later deploy), because a rollback runs old code
  against new data.
