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
npm run check   # types, formatting, the full suite inside workerd, security rules
npm run dev     # a local stratadb on http://localhost:8787
```

`npm run check` must pass before every commit; CI runs the same command. It
also builds the documentation site into `site/` (`npm run docs`) and fails
on a broken link; open `site/index.html` to read it as published.
After changing `wrangler.jsonc`, run `npm run types`.

### Security rules

The last step of `npm run check` is `npm run semguard`
(`scripts/semguard.sh check`): [semguard](https://github.com/leostera/semguard)
checks the code against rules over its syntax, and a rule that denies
fails the check. stratadb's own rules, one per security invariant, are
in `.semguard/rules`:

| Rule                           | Holds that                                                                                                                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `authenticated-routes`         | `route` calls `requireBearerToken` and `enforceRateLimit` before any handler or `dispatch`, but for /health; only routing code calls a `handle*`                                     |
| `validated-path-params`        | A route handler passes a path value (a key, a segment, a shard name) to nothing before a `validate*` call on it                                                                      |
| `constant-time-secret-compare` | Tokens, secrets and token hashes are never compared with `===`; `timingSafeEqual` does it (`secretsMatch`, `clientOfToken`)                                                          |
| `no-logged-secrets`            | No `log` or `console.*` call names a token, secret, hash, authorization header, client address, key, stored value or URL                                                             |
| `kv-writers`                   | Only `src/clients.ts` and `src/config.ts` write the CONFIG namespace (client token hashes, runtime config); only the Directory writes SHARD_MAP                                      |
| `worker-holds-no-storage`      | The request path's modules (`index`, `http`, `auth`, `scope`, `routes-*`) never touch a Durable Object's `storage` or `sql`                                                          |
| `scoped-data-routes`           | From every data route handler, no shard, coordinator, read cache or R2 object is reached before `requireKeys`, `requirePrefix` or `requireLedger`                                    |
| `admin-token-routes`           | `route` asks for the admin token by `ADMIN_PREFIX` and hands only that branch to the admin routes; each token secret is read in its own branch; data routes reach no operator action |
| `r2-writers`                   | Only `backup.ts`, `large-values.ts` and `shard.ts` put or delete objects in the bucket; the orphan sweep deletes nothing                                                             |
| `no-outbound-requests`         | Nothing in `src/` calls `fetch`, opens a socket or a WebSocket                                                                                                                       |
| `no-cors-headers`              | No string in `src/` names an `Access-Control-*` header                                                                                                                               |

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

## Server releases

The server deploys from `main` on every merge; a release names one of
those commits for people who install stratadb elsewhere (ore's installer
takes stratadb from a release). An admin tags a commit of `main` that
production runs, `vX.Y.Z` (Semantic Versioning; `vX.Y.Z-rc.1` makes a
prerelease), and pushes the tag. Move the `CHANGELOG.md` entries under
"Unreleased" to a heading for the version first. The tag's pipeline
runs the checks and the `bundles` step, which attaches
`stratadb-bundles-<tag>.tar.gz` to the tag's release
([deploying](docs/deploying.md#from-a-release-bundle)). Tags of any other
shape fail that step, so don't tag the client: it is released by its
version alone.

## Security issues

Please don't open public issues for vulnerabilities. See
[SECURITY.md](SECURITY.md).
