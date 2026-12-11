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

## Deploy your own

stratadb runs on any Cloudflare account with R2 enabled (Workers Paid is
recommended for production: higher request, CPU and storage limits). Nothing in it is tied to the account
it was built on except the `production` entry of `wrangler.jsonc`.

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

Copy the `production` environment in `wrangler.jsonc` and change:

| Field                          | To                                                             |
| ------------------------------ | -------------------------------------------------------------- |
| `name`                         | your Worker's name                                             |
| `vars.DEPLOYMENT`              | the same name (it namespaces the read cache)                   |
| `routes[0].pattern`            | a hostname on a zone in your account, such as `db.example.com` |
| `kv_namespaces[*].id`          | remove the ids for the first deploy, then pin what it created  |
| `r2_buckets[0].bucket_name`    | a bucket name of your own                                      |
| `analytics_engine_datasets[0]` | a dataset name of your own                                     |
| `ratelimits[*].namespace_id`   | numbers no other deployment on the account uses                |

A custom domain is what makes the read cache work. Then deploy it the
same way, with `--env <name>`, and pin the KV ids that the first deploy
printed so that every later deploy binds the same data. For deploys from
GitHub Actions, with an approval step, follow the one-time setup below.

After the first deploy:

1. Create a token per application with a scope
   ([API reference](api.md#per-client-tokens-and-scopes)) and keep
   `API_TOKEN` for yourself.
2. Put Cloudflare Access in front of `/admin` if you can.
3. Read the [runbook](runbook.md), at least "Daily checks", "Tokens" and
   "Backup and restore".

## Deploying

The rest of this page describes the repository's own deployment.

There is one deployed environment, `production`: the Worker
`stratadb-production`, with its own Durable Object data, KV namespaces and
R2 bucket. (The top level of `wrangler.jsonc` is only for local development
and tests.)

Every push to `main` runs `.github/workflows/deploy.yml`:

1. **check**: the gate (`npm run check`).
2. **production**: waits for approval, deploys, then a read-only smoke test
   (`scripts/smoke.mjs --read-only`).

Pull requests run the gate only (`.github/workflows/ci.yml`). Every pull
request, from a fork, a branch of this repository or Dependabot, runs on a
GitHub-hosted runner, never on ember: its code is not reviewed yet, and
the ember runners also carry the production deploy's secrets.

There is no staging environment, so nothing exercises a new version on
Cloudflare before production gets it. The gate runs the whole test suite
inside the real Workers runtime, and the approval step is the last check.

### One-time setup

In the repository's **Settings**:

| Where                              | Name                    | Value                                              |
| ---------------------------------- | ----------------------- | -------------------------------------------------- |
| Environment `production`, secret   | `CLOUDFLARE_API_TOKEN`  | token from the "Edit Cloudflare Workers" template  |
| Actions variables                  | `CLOUDFLARE_ACCOUNT_ID` | the Cloudflare account id (not a secret)           |
| Actions variables                  | `RUNNER`                | `ember` (omit to use GitHub-hosted runners)        |
| Environment `production`, secret   | `API_TOKEN`             | `openssl rand -hex 32` (for applications)          |
| Environment `production`, secret   | `ADMIN_TOKEN`           | a different `openssl rand -hex 32` (for operators) |
| Environment `production`, variable | `WORKER_URL`            | `https://db.wonbyte.dev`                           |
| Environment `monitoring`, secret   | `ANALYTICS_API_TOKEN`   | token with only "Account Analytics: Read"          |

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

### Self-hosted runners

With `RUNNER` set, the jobs that run on main (the deploy, its gate, the
monitors and drills) use those runners; pull requests and runs from other
branches never do. The workflow files choose the runner, though, and a pull
request can edit a workflow file. A self-hosted runner that also deploys
must therefore refuse such jobs itself:

- Put the runners in a **runner group** that only this repository may use,
  limited to the workflows on `refs/heads/main` (Settings → Actions →
  Runner groups → "Selected workflows", for example
  `wonbyte/stratadb/.github/workflows/deploy.yml@refs/heads/main`).
- Leave "Allow public repositories" off for the group, and in Settings →
  Actions → General require approval for workflows from fork pull requests.
- Prefer ephemeral runners (a fresh machine for each job), so one job can
  leave nothing behind for the next.
- When `RUNNER` is not set, take the repository out of the runners'
  access (for ember, the GitHub App's repository access): runners that
  are not used should not be reachable either.

The deploy uploads both tokens to the Worker, so the GitHub environment
secrets are the single source of truth. Changing one cuts off every client
that still uses the old value, so rotate without downtime:

1. `wrangler secret put API_TOKEN_NEXT --env production` with the new value;
   both are now accepted (`ADMIN_TOKEN_NEXT` for the admin token).
2. Move every client (ore's `STRATADB_TOKEN`, say) to the new value.
3. Set the new value as the `API_TOKEN` environment secret, re-run the Deploy
   workflow, then `wrangler secret delete API_TOKEN_NEXT --env production`.

The deploy refuses to run if either token is missing or if they are the
same.

### Rules

- Always deploy with `wrangler deploy` (the workflow does). The configuration
  declares Durable Object classes in `exports`, so `wrangler versions upload`
  and gradual rollouts are rejected by Cloudflare.
- A rollback cannot cross a deploy that changed the `exports` block. Treat
  such deploys as one-way and ship them on their own.
- Schema and RPC changes must work with the previous code version (expand
  first, contract in a later deploy), because a rollback runs old code
  against new data.
