# Security

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's
[private vulnerability reporting](https://github.com/wonbyte/stratadb/security/advisories/new)
("Report a vulnerability" on the repository's Security tab). Do not open a
public issue. Include what you found, how to reproduce it, and what an
attacker could do with it.

You can expect an acknowledgement within a few days and a fix, or a plan,
as soon as the issue is understood. Fixes land on `main` (and, for the
client, in a new npm release); the advisory is published once they have.
This project maintains no deployment of its own: every deployment is its
operator's, so operators apply a server fix by redeploying from `main`
([deploying](docs/deploying.md#deploy-to-your-own-account)).

## Supported versions

The server is supported at the head of `main`. For the client, the
latest minor version receives fixes.

## Security model

The full threat model (who can attack, what must hold, what reviews look
for) is in [THREAT-MODEL.md](THREAT-MODEL.md).

- Every route except `GET /health` needs a bearer token. Data routes and
  operator routes (`/admin`) use separate tokens, and neither opens the
  other's routes.
- Per-client tokens are stored only as SHA-256 hashes, can be revoked at
  run time and can be scoped to key prefixes, a level of ledger access and
  ledger account prefixes.
- Token comparisons are constant time. Requests are rate limited per
  client, and failed authentications per address.
- stratadb is a server-side API: it sends no CORS headers and its tokens
  must never reach a browser.
- Request paths, which contain keys, are never logged.
- Every value, including deleted and replaced ones, stays in the R2
  backup history for 30 to 37 days. See "Erasing data" in the
  [runbook](docs/runbook.md).

Out of scope: denial of service by an authenticated client within its
rate limit, and anything that needs the Cloudflare account itself.
