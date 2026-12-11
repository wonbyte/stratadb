#!/usr/bin/env bash
# The weekly load test: deploy a throwaway stratadb-loadtest Worker with
# tokens made up for this run, wait until it answers, put load on it, and
# delete it and its data whatever happened.
#
# Optional: DURATION (60), CONCURRENCY (32), ACCOUNTS (40), BUDGET.
set -euo pipefail
: "${CLOUDFLARE_API_TOKEN:?}" "${CLOUDFLARE_ACCOUNT_ID:?}"
DURATION="${DURATION:-60}"
CONCURRENCY="${CONCURRENCY:-32}"
ACCOUNTS="${ACCOUNTS:-40}"
BUDGET="${BUDGET:-kv-read:p99:250,kv-write:p99:300,kv-list:p99:400,kv-batch:p99:500,kv-commit-2pc:p99:700,transfer-local:p99:250,transfer-2pc:p50:320,transfer-2pc:p99:650}"

node scripts/teardown.mjs stratadb-loadtest --before-deploy
trap 'node scripts/teardown.mjs' EXIT

API_TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64url"))')"
ADMIN_TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64url"))')"
export API_TOKEN ADMIN_TOKEN
scripts/deploy.sh loadtest

LOAD_URL="$(node scripts/ore/wait-for.mjs stratadb-loadtest 1)"
export LOAD_URL LOAD_API_TOKEN="$API_TOKEN" LOAD_ADMIN_TOKEN="$ADMIN_TOKEN"
LOAD_CONFIRM="$(node -e 'console.log(new URL(process.env.LOAD_URL).hostname)')"
export LOAD_CONFIRM
node scripts/load.mjs \
  --duration="$DURATION" \
  --concurrency="$CONCURRENCY" \
  --accounts="$ACCOUNTS" \
  --budget="$BUDGET" \
  --json=load-report.json
