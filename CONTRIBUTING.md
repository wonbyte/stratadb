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
npm run check   # types, formatting and the full suite, inside workerd
npm run dev     # a local stratadb on http://localhost:8787
```

`npm run check` must pass before every commit; CI runs the same command. It
also builds the documentation site into `site/` (`npm run docs`) and fails
on a broken link; open `site/index.html` to read it as published.
After changing `wrangler.jsonc`, run `npm run types`.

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

## Security issues

Please don't open public issues for vulnerabilities. See
[SECURITY.md](SECURITY.md).
