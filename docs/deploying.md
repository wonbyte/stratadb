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
| `rateLimits.CALLER_RATE_LIMITER` | yes      | `namespaceId`, `limit`: service-binding calls per minute per caller name (such as an application's web, queue and cron Workers). Size it at a few times your busiest minute                                     |

A rate limit's `namespaceId` is a positive integer of your choosing that
no other Worker on the account uses: two Workers with the same id share
one counter, and Cloudflare offers no way to list the ids in use, so pick
numbers unlikely to clash, such as two random six-digit ones (not the
example's). The tokens are never in the
settings file.

Without a `domain`, everything works but the read cache: the Cache API
stores nothing on workers.dev, so every read goes to a shard. Whether a
service-binding caller gets cache hits on a deployment without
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

The repository is <https://github.com/wonbyte/stratadb>, and its pipeline
is GitHub Actions (`.github/workflows/`). Every pull request runs the gate,
`ci.yml`: **check** (`npm run check`, on the Node.js of `.nvmrc`) and
**oldest-node** (the same check on Node.js 22.12, the oldest that
`package.json` allows). Pull requests always run on GitHub-hosted runners.

Every push to `main` runs `deploy.yml`:

1. **check**: the gate (`ci.yml`).
2. **production**: waits for approval in the `production` environment,
   deploys (`scripts/deploy.sh production`), runs a read-only smoke test
   (`scripts/smoke.mjs --read-only`) against the `domain` of
   `deploy/production.json`, `https://db.wonbyte.dev`, and publishes the
   docs site (`wrangler.docs.jsonc`).

A push to `main` that changes `client/` also runs `client.yml`: the gate,
then it publishes `@wonbyte/stratadb-client` from the `npm` environment by
trusted publishing, unless its version is out already.

The monitors and drills have schedules of their own (UTC), and each can
also be started by hand ("Run workflow"):

| Workflow            | When            | What                                                                      |
| ------------------- | --------------- | ------------------------------------------------------------------------- |
| `latency-alert.yml` | hourly at :41   | `scripts/latency-check.mjs` (runbook), `monitoring` environment           |
| `restore-drill.yml` | the 3rd, 04:17  | `scripts/restore-drill.mjs` against production, after approval            |
| `load-test.yml`     | Mondays, 05:23  | a throwaway Worker (`deploy/loadtest.json`), after approval               |
| `deploy-guide.yml`  | the 14th, 06:37 | this guide's "Try it on workers.dev", as `stratadb-guide`, after approval |

Dependabot (`.github/dependabot.yml`) opens weekly pull requests for newer
npm packages and GitHub Actions.

There is no staging environment, so nothing exercises a new version on
Cloudflare before production gets it. The gate runs the whole test suite
inside the real Workers runtime, and the approval step is the last check.

### One-time setup

In the repository's **Settings**:

| Where                            | Name                    | Value                                               |
| -------------------------------- | ----------------------- | --------------------------------------------------- |
| Environment `production`, secret | `CLOUDFLARE_API_TOKEN`  | token from the "Edit Cloudflare Workers" template   |
| Environment `production`, secret | `CLOUDFLARE_ACCOUNT_ID` | the Cloudflare account id                           |
| Environment `production`, secret | `API_TOKEN`             | `openssl rand -hex 32` (for applications)           |
| Environment `production`, secret | `ADMIN_TOKEN`           | a different `openssl rand -hex 32` (for operators)  |
| Environment `monitoring`, secret | `ANALYTICS_API_TOKEN`   | token with only "Account Analytics: Read"           |
| Environment `monitoring`, secret | `CLOUDFLARE_ACCOUNT_ID` | the Cloudflare account id                           |
| Actions variables                | `RUNNER`                | a self-hosted runner label (omit for GitHub-hosted) |
| Actions variables                | `LATENCY_BUDGETS`       | optional, overrides the latency alert's budgets     |

The deploy refuses to run if `API_TOKEN` or `ADMIN_TOKEN` is missing or if
they are the same.

Production is served on a custom domain, `db.wonbyte.dev`, because the
Cache API is a no-op on `workers.dev` addresses: the read cache would never
hit there. Creating the domain on deploy needs a token that may also edit
Workers Routes and DNS on the `wonbyte.dev` zone.

Add yourself as a **required reviewer** on the `production` environment to
get the approval step, and limit its **deployment branches** to `main`.
Keep the Cloudflare credentials as secrets of that environment, not of the
repository: repository secrets are readable by any workflow on any branch,
which could then deploy without the approval step.

Limit the **deployment branches** of every other environment to `main`
too, or a workflow on any branch can enter it and read its secrets:

- `monitoring`: holds `ANALYTICS_API_TOKEN`.
- `npm`: holds no secret, but npm's trusted publisher for
  `@wonbyte/stratadb-client` names it (repository `wonbyte/stratadb`,
  workflow `client.yml`, environment `npm`), so only a job on `main` can
  publish the client.

In Settings → Actions → General, require approval for workflows from fork
pull requests, and protect `main` with a branch rule that requires the
**check** and **oldest-node** checks and a pull request.

### Self-hosted runners

With `RUNNER` set, every job but the pull request gate and the client
publish uses those runners. The workflow files choose the runner, though,
and a pull request can edit a workflow file. A self-hosted runner that
also deploys must therefore refuse such jobs itself:

- Put the runners in a **runner group** that only this repository may use,
  limited to the workflows on `refs/heads/main` (Settings → Actions →
  Runner groups → "Selected workflows", for example
  `wonbyte/stratadb/.github/workflows/deploy.yml@refs/heads/main`).
- Leave "Allow public repositories" off for the group.
- Prefer ephemeral runners (a fresh machine for each job), so one job can
  leave nothing behind for the next. The runners need no Node.js: every
  job installs it with `actions/setup-node`.
- When `RUNNER` is not set, take the repository out of the runners'
  access: runners that are not used should not be reachable either.

### Tokens

The deploy uploads both tokens to the Worker, so the `production`
environment secrets are the single source of truth. Changing one cuts off
every client that still uses the old value, so rotate without downtime:

1. `wrangler secret put API_TOKEN_NEXT --name stratadb-production` with the new value;
   both are now accepted (`ADMIN_TOKEN_NEXT` for the admin token).
2. Move every client to the new value.
3. Set the new value as the `API_TOKEN` environment secret, re-run the
   Deploy workflow, then `wrangler secret delete API_TOKEN_NEXT --name stratadb-production`.

### Rules

- Always deploy with `wrangler deploy` (the pipeline does). The configuration
  declares Durable Object classes in `exports`, so `wrangler versions upload`
  and gradual rollouts are rejected by Cloudflare.
- A rollback cannot cross a deploy that changed the `exports` block. Treat
  such deploys as one-way and ship them on their own.
- Schema and RPC changes must work with the previous code version (expand
  first, contract in a later deploy), because a rollback runs old code
  against new data.
