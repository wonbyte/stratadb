# Contributing

Thanks for helping. Bug reports, docs fixes and focused pull requests are
all welcome.

## Before you start

For anything bigger than a small fix, open an issue first and describe the
problem and the change you have in mind. stratadb guards money and data,
so changes to transactions, the ledger, resharding or backups get a
careful review, and a short design note in the issue saves both of us
time.

## Develop

You need Node.js 22.12 or newer (`.nvmrc`).

```sh
npm ci
cp .dev.vars.example .dev.vars
npm run check   # types, formatting, docs build, semguard, spock, then vitest
npm run dev     # a local stratadb on http://localhost:8787
```

`npm run check` runs, in this order: `wrangler types --check` (the
generated `worker-configuration.d.ts` matches `wrangler.jsonc`), `tsc`
for the Worker, the tests and the client, `prettier --check`, the
documentation build (`scripts/build-docs.mjs`, which writes `site/` and
fails on a broken link; open `site/index.html` to read it as
published), the semguard rules (`npm run semguard`), the spock models
(`npm run spock`) and, last, the test suite inside workerd
(`vitest run`). It must pass before every commit; CI (GitHub Actions,
`.github/workflows/ci.yml`) runs the same command on every pull request
and every push to main, on the Node.js of `.nvmrc` and on Node.js 22.12.
After changing `wrangler.jsonc`, run `npm run types`. Working with a
coding agent? [AGENTS.md](AGENTS.md) has the commands, a map of the
repository and the invariants on one page.

### Security rules

After the docs build, `npm run check` runs `npm run semguard`
(`scripts/semguard.sh check`): [semguard](https://github.com/leostera/semguard)
checks the code against rules over its syntax, and a rule that denies
fails the check. stratadb's own rules, one per security invariant, are
in `.semguard/rules`:

| Rule                                   | Holds that                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authenticated-routes`                 | `route` calls `requireBearerToken`, `enforceRateLimit` and `refuseWritesWhenReadOnly` before any handler or `dispatch`, but for /health; only routing code calls a `handle*`                                                                                                                                                                                                                                                                                                     |
| `validated-path-params`                | A route handler passes a path value (a key, a segment, a shard name) to nothing before a `validate*` call on it                                                                                                                                                                                                                                                                                                                                                                  |
| `constant-time-secret-compare`         | Tokens, secrets and token hashes are never compared with `===`; `timingSafeEqual` does it (`secretsMatch`, `clientOfToken`)                                                                                                                                                                                                                                                                                                                                                      |
| `no-logged-secrets`                    | No `log` or `console.*` call names a token, secret, hash, authorization header, client address, key, stored value, URL, path, prefix, `after` or `cursor`, or a slot move's row key (`pk`), nor a local name set to one (or to an object, template or `??` holding one); account, transfer and transaction ids and idempotency keys (`transferId`, `txnId`, `transactionId`, `idempotencyKey`, `accountId`, `lostLegs`...) only through `logRef`/`logRefs`                       |
| `domain-errors-logged-by-code`         | No log line reads a `.message`, `.reason` or `.stack`, calls `String(...)` or `.toString()`, puts an error in a template, names a local set to an error's message or destructured from an error, or has a non-literal `reason` field; a function that builds an `errorMessage` field tests `instanceof DomainError` first, and logs a domain error by its code (its reason can name a key or an id)                                                                              |
| `kv-writers`                           | Only `src/clients.ts` and `src/config.ts` write the CONFIG namespace (client token hashes, runtime config); only the Directory writes SHARD_MAP                                                                                                                                                                                                                                                                                                                                  |
| `worker-holds-no-storage`              | The request path's modules (`index`, `http`, `auth`, `scope`, `routes-*`) never touch a Durable Object's `storage` or `sql`                                                                                                                                                                                                                                                                                                                                                      |
| `scoped-data-routes`                   | From every data route handler, no shard, coordinator, read cache or R2 object is reached before `requireKeys`, `requirePrefix` or `requireLedger`                                                                                                                                                                                                                                                                                                                                |
| `admin-token-routes`                   | `route` asks for the admin token by `ADMIN_PREFIX` and hands only that branch to the admin routes; each token secret is read in its own branch; data routes reach no operator action                                                                                                                                                                                                                                                                                             |
| `r2-writers`                           | Only `backup.ts` and `large-values.ts` put objects in the bucket; only `pruneBackups`, `discardBlob` and `Shard.sweepExpired` delete them; the orphan sweep deletes nothing                                                                                                                                                                                                                                                                                                      |
| `no-outbound-requests`                 | Nothing in `src/` names `fetch` (a call, an alias, `Reflect.apply`, a member), opens a socket or a WebSocket, indexes `globalThis`/`self` by a computed name or calls `Reflect.*` on them                                                                                                                                                                                                                                                                                        |
| `no-cors-headers`                      | No string or template in `src/` names an `Access-Control-*` header, and no `+` builds one                                                                                                                                                                                                                                                                                                                                                                                        |
| `idempotent-retries`                   | A method called on a stub inside `withRetry`, `callOwner`, `callSharedOwner` or `callShard` is on the rule's list of idempotent methods                                                                                                                                                                                                                                                                                                                                          |
| `bounded-body-reads`                   | Outside `src/http.ts` nothing calls `json()`, `text()`, `arrayBuffer()`, `blob()` or `formData()` on a request (also cast, cloned or by brackets) or names its `body` (also destructured); `readBodyBytes` and `readBodyText` always get a limit                                                                                                                                                                                                                                 |
| `client-encodes-paths`                 | A client request's `path` is a literal, `keyPath(...)` or a template of `segment(...)`/`keyPath(...)` calls; its retried writes send an `idempotency-key`                                                                                                                                                                                                                                                                                                                        |
| `cache-namespace`                      | Only `src/read-cache.ts` names `caches`; cache keys are `pointerUrl`/`valueUrl` under the origin from `cacheOrigin`, which reads no request                                                                                                                                                                                                                                                                                                                                      |
| `errors-carry-no-internals`            | In a `catch`, `errorResponse`, `jsonResponse` and `new DomainError` never get the caught value's `.message`, `.stack` or text, unless it is a `DomainError`                                                                                                                                                                                                                                                                                                                      |
| `crypto-randomness`                    | `Math.random` appears only in `src/retry.ts` and the client, for backoff jitter                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ledger-account-scope`                 | From the ledger route handler, no shard or coordinator is reached before `requireAccounts` (`requireLedger` alone does not do)                                                                                                                                                                                                                                                                                                                                                   |
| `error-codes-complete`                 | Every string in `ERROR_CODES` is on the rule's list of codes, every listed code is in `ERROR_CODES` and in the client's `StrataErrorCode`                                                                                                                                                                                                                                                                                                                                        |
| `no-await-in-transactionSync`          | A `transactionSync` callback has no `await` and calls no promise-returning function or `this` method of its file                                                                                                                                                                                                                                                                                                                                                                 |
| `idempotency-header-validated`         | The `Idempotency-Key` header (by any constant naming it, through aliases; only the constant itself exported) is read into a name that goes to a `validate*` call before any other call; a request's headers are read one at a time                                                                                                                                                                                                                                               |
| `secrets-only-in-secretFor`            | `API_TOKEN`, `ADMIN_TOKEN` and their `_NEXT` are named (member, string, local name) only in `secretFor` (`src/auth.ts`); `env` is never indexed by a computed name                                                                                                                                                                                                                                                                                                               |
| `console-only-in-log`                  | Only `src/log.ts` names `console` in `src/`; the client never does                                                                                                                                                                                                                                                                                                                                                                                                               |
| `storage-deleteAll-sanctioned`         | `storage.deleteAll()` is called only in `Shard.discardCopy`                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `domain-errors-not-thrown-over-rpc`    | A Shard, Coordinator or Directory method answering a `Result` has no `throw` of its own (a re-throw of an infrastructure error carries an exception)                                                                                                                                                                                                                                                                                                                             |
| `no-dynamic-code`                      | Neither `src/` nor `client/src/` names `eval` or `Function`, called or not                                                                                                                                                                                                                                                                                                                                                                                                       |
| `validated-query-params`               | A `searchParams` value is compared, handed to a named checker, or bound to a name checked before any other call gets it; the parameters are read only with `get`/`has`                                                                                                                                                                                                                                                                                                           |
| `clock-orders-nothing`                 | No binding, property, assignment or function named seq, version, lsn, fence or attempt takes `Date.now()` (`nextAttempt` is the marked exception)                                                                                                                                                                                                                                                                                                                                |
| `idempotency-keys-client-scoped`       | In `routes-kv.ts` and `routes-transactions.ts`, the `Idempotency-Key` header's value (its name followed through aliases) goes to `storedIdempotencyKey`, and otherwise only to a validator or a comparison; every `headers.get` names a literal or a constant                                                                                                                                                                                                                    |
| `transfer-id-scoped`                   | From the ledger route handler, neither `callSharedOwner`, `coordinatorFor` nor a stub's `transfer(...)`/`run(...)` (in a callback too) is reached before `requireTransferId` (by line: a check in an `if` counts)                                                                                                                                                                                                                                                                |
| `keys-compared-in-sqlite-order`        | No `<`, `<=`, `>` or `>=` in `src/` compares a key, `after`, `prefix`, `upTo`, `cursor` or `next` (also as `String(...)`; outside `compareKeys`; numbers aside); no `.sort()`/`.toSorted()` without a comparator and no `localeCompare` (ASCII names carry exceptions)                                                                                                                                                                                                           |
| `server-timing-api-token-only`         | The `server-timing` header is named only in the branch whose test is `... === DEFAULT_CLIENT` or a `&&` with it as a conjunct                                                                                                                                                                                                                                                                                                                                                    |
| `header-reads-by-constant`             | Every `get`/`has` of a headers object in `src/` (a `.headers`, a `new Headers(...)`, a name declared `Headers` or a local set to one) names its header by a string literal, an UPPER_CASE `const` set to one, or an imported constant (never a template, `+`, local, `let` or parameter, however spelled); a `*_HEADER` constant is set to a literal                                                                                                                             |
| `env-never-whole`                      | `env`, `ctx`, `request` (or `.env`, `.request`, or any name declared `Cloudflare.Env`, `Env`, `Request`, `RequestContext` or `Headers`) and a request's `.headers`, a local set to one, or a literal holding one, are never passed to `JSON.stringify`, `structuredClone`, `Object.values`/`entries`/`keys`/`assign`/`fromEntries`/`getOwnPropertyNames`/`getOwnPropertyDescriptors`, `Reflect.ownKeys` or a log call, nor spread, nor enumerated with `for ... in`/`for ... of` |
| `data-routes-reach-objects-via-router` | The data routes (every `routes-*.ts` but `routes-admin.ts` and `routes-backup.ts`) never name the `SHARD`, `COORDINATOR` or `DIRECTORY` namespace nor destructure `env`: shards through `callOwner`/`callSharedOwner`, coordinators through `coordinatorFor`; stubs (`getByName`, `idFromName`...) are taken only in the modules listed in the rule; `env` (also a name declared `Env` or a local set to it) is never read by a computed name or `Reflect.get`                   |
| `client-bodies-typed`                  | In `client/src`, an answer's body is read (`text()`, `json()`, `arrayBuffer()`, `blob()`, `formData()`, `bytes()`, `getReader()`, also through `.call`/`.apply`; `pipeThrough`/`pipeTo`/`tee`; a response's `.body` but to `cancel()` it) only in `readBody`, which maps a failure to a `StrataError`; no body method of a response is taken uncalled (`.bind`, `Reflect.apply`), read by a computed name, or destructured                                                       |
| `sql-text-from-constants`              | The SQL text of every `exec` on a `sql`, a `.sql`, a name declared `SqlStorage` or a local set to one, in `src/`, is a literal, an UPPER_CASE `const` of SQL text (not a parameter or `let`), a `const` of SQL text, or a template of those, `placeholders(n)` and a table spec's names (not a `spec` built from a caller's values); `exec` is never taken off its receiver; values go as bound parameters                                                                       |
| `log-fields-flat`                      | The fields of every `log(...)` in `src/` are an object literal (or `errorFields(...)`) with no spread but `...errorFields(...)`, each field a literal, an UPPER_CASE constant, `logRef`/`logRefs`, a number or boolean by its shape (`.length`, arithmetic, a comparison, a name declared `number`/`boolean`), or under a short list of names of the service's own identifiers (request id, shard, slot, state, version...)                                                      |
| `scope-prefixes-validated`             | A client scope built in `src/` whose `keys` is not a literal or a constant's member is built in a function that calls `validatePrefix` (a stored record's carries an exception)                                                                                                                                                                                                                                                                                                  |

Each rule's comment says what it accepts. A justified exception is
written where it is made, with its reason:
`// semguard: -validated-path-params -- <reason>` on the line before
(`semguard-file:` for a whole file). `.semguard/fixture` holds a caught
and an allowed example of each rule, and `scripts/semguard-fixture.mjs`
(run by the same step) fails if what the rules find there changes, or if
a rule catches none of them; after
changing a rule on purpose, `SEMGUARD=$(scripts/tool.sh semguard) node
scripts/semguard-fixture.mjs --update` rewrites `expected.txt`.

The `typescript` and `structure` packs run too. Their errors deny (module
cycles only warn: the Durable Objects' modules import each other), and
their warnings are reported. `.semguard/baseline.json` accepts the
warnings the code had when semguard came in, so a check shows only new
ones; `scripts/semguard.sh baseline` rewrites it once some are fixed.
`scripts/semguard.sh` takes the binary from `scripts/tool.sh` (a pinned,
checksummed release); other arguments go to semguard:
`scripts/semguard.sh query '<datalog>'` tries a query,
`scripts/semguard.sh facts --file <path>` shows what rules see.

## Pull requests

Open pull requests against `main` on
[GitHub](https://github.com/wonbyte/stratadb); the template lists what a
reviewer checks. A pull request merges once CI passes and it is reviewed.
Merging deploys nothing: the maintainer deploys by hand
([deploying](docs/deploying.md#deploy-to-your-own-account)).

- One change per pull request, with tests. A bug fix comes with a test
  that fails without it.
- Keep behaviour and the docs in step: `docs/api.md` for anything a
  client sees, `docs/runbook.md` for anything an operator does, and a
  line in `CHANGELOG.md` under "Unreleased".
- Schema and RPC changes must work with the previous version of the code
  (expand first, contract in a later change): a rollback runs old code
  against new data.
- No new runtime dependencies without discussing it first.
- Never commit secrets. Local tokens live in `.dev.vars`, which git
  ignores.

## The client

The TypeScript client lives in `client/`. Bump its version in
`client/package.json` (Semantic Versioning) and add a `CHANGELOG.md`
entry; merging to `main` publishes it.

## Security issues

Please don't open public issues for vulnerabilities. See
[SECURITY.md](SECURITY.md).
