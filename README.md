# stratadb

A sharded, transactional, distributed key-value and ledger database on
Cloudflare (Workers, SQLite Durable Objects, KV, Cache API, R2).

## Status

| Step | Scope                                              | State   |
| ---- | -------------------------------------------------- | ------- |
| 1-2  | Worker, one SQLite shard, key-value API            | done    |
| 3    | Double-entry ledger, idempotency, migrations       | done    |
| 4    | CI/CD, authentication, staging and production      | done    |
| 5+   | Sharding, cross-shard transactions, MVCC, and more | pending |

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

## Deploying

There are two deployed environments, each a separate Worker with its own
Durable Object data: `stratadb-staging` and `stratadb-production`.

Every push to `main` runs `.github/workflows/deploy.yml`:

1. **check**: the gate (`npm run check`).
2. **staging**: deploy, then the full smoke test (`scripts/smoke.mjs`).
3. **production**: waits for approval, deploys, then a read-only smoke test.

Pull requests run the gate only (`.github/workflows/ci.yml`).

### One-time setup

In the repository's **Settings**:

| Where                              | Name                    | Value                                                 |
| ---------------------------------- | ----------------------- | ----------------------------------------------------- |
| Actions secrets                    | `CLOUDFLARE_API_TOKEN`  | token from the "Edit Cloudflare Workers" template     |
| Actions secrets                    | `CLOUDFLARE_ACCOUNT_ID` | the Cloudflare account id                             |
| Actions variables                  | `RUNNER`                | `ember` (omit to use GitHub-hosted runners)           |
| Environment `staging`, secret      | `API_TOKEN`             | `openssl rand -hex 32`                                |
| Environment `staging`, variable    | `WORKER_URL`            | `https://stratadb-staging.<subdomain>.workers.dev`    |
| Environment `production`, secret   | `API_TOKEN`             | a different `openssl rand -hex 32`                    |
| Environment `production`, variable | `WORKER_URL`            | `https://stratadb-production.<subdomain>.workers.dev` |

Add yourself as a **required reviewer** on the `production` environment to
get the approval step. The deploy uploads each environment's `API_TOKEN` to
its Worker, so the GitHub environment secret is the single source of truth:
to rotate a token, change the secret and re-run the Deploy workflow.

### Rules

- Always deploy with `wrangler deploy` (the workflow does). The configuration
  declares Durable Object classes in `exports`, so `wrangler versions upload`
  and gradual rollouts are rejected by Cloudflare.
- A rollback cannot cross a deploy that changed the `exports` block. Treat
  such deploys as one-way and ship them on their own.
- Schema and RPC changes must work with the previous code version (expand
  first, contract in a later deploy), because a rollback runs old code
  against new data.

## API

Every error has the shape `{ "error", "reason", "requestId" }`. Every
response carries an `x-request-id` header.

Every route except `GET /health` requires `Authorization: Bearer <API_TOKEN>`.

### Key-value

| Request            | Success                 | Notes                               |
| ------------------ | ----------------------- | ----------------------------------- |
| `GET /kv/<key>`    | 200, the value as text  | 404 when missing                    |
| `PUT /kv/<key>`    | 201 created, 200 update | body is the value, at most 65,536 B |
| `DELETE /kv/<key>` | 204                     | idempotent: 204 even if missing     |

Keys are at most 512 bytes of UTF-8 and may contain slashes.

### Ledger

Amounts are integers in minor units (for example cents). "user" accounts
cannot go negative; "system" accounts can, and money enters the ledger as a
transfer from a system account. The sum of all balances is therefore always
zero.

| Request                             | Success                  |
| ----------------------------------- | ------------------------ |
| `PUT /ledger/accounts/<id>`         | 201 created, 200 existed |
| `GET /ledger/accounts/<id>`         | 200                      |
| `GET /ledger/accounts/<id>/entries` | 200, `?after=&limit=`    |
| `POST /ledger/transfers`            | 201, or 200 on a replay  |
| `GET /ledger/transfers/<id>`        | 200                      |

`POST /ledger/transfers` requires an `Idempotency-Key` header, which becomes
the transfer id, and a JSON body `{ "fromAccount", "toAccount", "amount" }`.
Repeating a request with the same key returns the stored transfer with
`Idempotent-Replayed: true` and moves no money. Reusing a key with different
parameters is a 409.

## Layout

| File                   | Purpose                                             |
| ---------------------- | --------------------------------------------------- |
| `src/index.ts`         | Worker entry: routing, request ids, access log      |
| `src/auth.ts`          | Bearer-token authentication                         |
| `src/http.ts`          | Responses, error-to-HTTP mapping, bounded bodies    |
| `src/routes-kv.ts`     | Key-value routes                                    |
| `src/routes-ledger.ts` | Ledger routes                                       |
| `src/shard-client.ts`  | Shard selection and the retry-wrapped RPC call      |
| `src/retry.ts`         | The one retry policy (backoff, jitter, no overload) |
| `src/shard.ts`         | Shard Durable Object: RPC surface over SQLite       |
| `src/ledger.ts`        | Double-entry ledger logic and audit                 |
| `src/migrations.ts`    | Numbered, forward-only schema migrations            |
| `src/errors.ts`        | Error codes, `Result`, `DomainError`                |
| `src/validation.ts`    | Limits and validators shared by Worker and shard    |
| `src/log.ts`           | Structured JSON logs                                |
| `scripts/deploy.sh`    | Deploys one environment together with its secret    |
| `scripts/smoke.mjs`    | Smoke test against a deployed Worker                |
