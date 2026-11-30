# stratadb

A sharded, transactional, distributed key-value and ledger database on
Cloudflare (Workers, SQLite Durable Objects, KV, Cache API, R2).

## Status

| Step | Scope                                              | State   |
| ---- | -------------------------------------------------- | ------- |
| 1-2  | Worker, one SQLite shard, key-value API            | done    |
| 3    | Double-entry ledger, idempotency, migrations       | done    |
| 4    | CI/CD, authentication, staging and production      | pending |
| 5+   | Sharding, cross-shard transactions, MVCC, and more | pending |

## Develop

Requires Node.js 22.12 or newer.

```sh
npm ci
npm run check   # types, formatting and the full test suite
npm run dev     # local Worker on http://localhost:8787
```

`npm run check` is the gate: it must pass before every commit. After changing
`wrangler.jsonc`, run `npm run types` to regenerate
`worker-configuration.d.ts` (never edit that file by hand).

## API

Every error has the shape `{ "error", "reason", "requestId" }`. Every
response carries an `x-request-id` header.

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
