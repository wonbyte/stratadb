#!/usr/bin/env bash
# Deploys one deployment and sets its secrets in the same step.
#
# Usage: scripts/deploy.sh <name>   (the settings file deploy/<name>.json)
#
# The Wrangler configuration is generated from wrangler.jsonc and the
# settings file (scripts/deploy-config.mjs) and deployed with `-c` and
# `--env <name>`.
#
# Required environment variables:
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID   read by Wrangler
#   API_TOKEN                                     the bearer token clients of
#                                                 this deployment must send
#   ADMIN_TOKEN                                   the bearer token for the
#                                                 operator routes (/admin)
#
# Why the secrets travel with the deploy: `wrangler deploy --secrets-file`
# uploads them together with the code, so a brand-new deployment is never
# live without its tokens, and the values in the CI secrets are the
# single source of truth.
set -euo pipefail

name="${1:?usage: scripts/deploy.sh <name>}"

for secret in API_TOKEN ADMIN_TOKEN; do
  if [ -z "${!secret:-}" ]; then
    echo "deploy: the ${secret} secret is not set for the '${name}' deployment" >&2
    exit 2
  fi
done
if [ "${API_TOKEN}" = "${ADMIN_TOKEN}" ]; then
  echo "deploy: API_TOKEN and ADMIN_TOKEN must be different values" >&2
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
    JSON.stringify({
      API_TOKEN: process.env.API_TOKEN,
      ADMIN_TOKEN: process.env.ADMIN_TOKEN,
    })
  );
'

# Always `wrangler deploy`: the configuration declares Durable Object classes
# in `exports`, which `wrangler versions upload` and gradual rollouts reject.
config="$(node scripts/deploy-config.mjs "${name}")"
npx wrangler deploy -c "${config}" --env "${name}" --secrets-file "${secrets_file}"
