#!/usr/bin/env bash
# Deploys one environment and sets its API_TOKEN secret in the same step.
#
# Usage: scripts/deploy.sh <environment>   (an entry under "env" in wrangler.jsonc)
#
# Required environment variables:
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID   read by Wrangler
#   API_TOKEN                                     the bearer token clients of
#                                                 this environment must send
#
# Why the secret travels with the deploy: `wrangler deploy --secrets-file`
# uploads the secret together with the code, so a brand-new environment is
# never live without its token, and the value in the GitHub environment is
# the single source of truth.
set -euo pipefail

environment="${1:?usage: scripts/deploy.sh <environment>}"

if [ -z "${API_TOKEN:-}" ]; then
  echo "deploy: the API_TOKEN secret is not set for the '${environment}' GitHub environment" >&2
  exit 2
fi

# The file is created readable only by this user and removed on exit, even
# when the deploy fails. Node writes it so the value never appears in a
# command line or in the job log.
secrets_file="$(mktemp)"
trap 'rm -f "${secrets_file}"' EXIT
chmod 600 "${secrets_file}"
SECRETS_FILE="${secrets_file}" node -e '
  const { writeFileSync } = require("node:fs");
  writeFileSync(
    process.env.SECRETS_FILE,
    JSON.stringify({ API_TOKEN: process.env.API_TOKEN })
  );
'

# Always `wrangler deploy`: the configuration declares Durable Object classes
# in `exports`, which `wrangler versions upload` and gradual rollouts reject.
npx wrangler deploy --env "${environment}" --secrets-file "${secrets_file}"
