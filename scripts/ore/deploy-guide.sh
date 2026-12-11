#!/usr/bin/env bash
# The monthly check of docs/deploying.md: deploy stratadb-guide the way the
# guide says, run the README tour against it, and delete it and its data
# whatever happened.
set -euo pipefail
: "${CLOUDFLARE_API_TOKEN:?}" "${CLOUDFLARE_ACCOUNT_ID:?}"

node scripts/teardown.mjs stratadb-guide --before-deploy
trap 'node scripts/teardown.mjs stratadb-guide' EXIT

secrets_file="$(mktemp)"
chmod 600 "$secrets_file"
GUIDE_API_TOKEN="$(openssl rand -hex 32)"
GUIDE_ADMIN_TOKEN="$(openssl rand -hex 32)"
printf 'API_TOKEN=%s\nADMIN_TOKEN=%s\n' "$GUIDE_API_TOKEN" "$GUIDE_ADMIN_TOKEN" > "$secrets_file"
for attempt in 1 2 3; do
  if npx wrangler deploy --name stratadb-guide --secrets-file "$secrets_file" 2>&1 | tee deploy.log; then
    break
  fi
  if [ "$attempt" = 3 ] || ! grep -q 'code: 10073' deploy.log; then
    rm -f "$secrets_file"
    exit 1
  fi
  echo "the bucket name is blocked for a minute after a deletion; again"
  sleep 65
done
rm -f "$secrets_file"

# A new workers.dev address can answer once and then fail (Cloudflare
# error 1042) for a minute or two while it propagates: up means 20 good
# answers in a row, on /health and on an authenticated route.
GUIDE_URL="$(GUIDE_API_TOKEN="$GUIDE_API_TOKEN" node scripts/ore/wait-for.mjs stratadb-guide 20)"
export TOUR_URL="$GUIDE_URL" TOUR_TOKEN="$GUIDE_API_TOKEN" TOUR_ADMIN_TOKEN="$GUIDE_ADMIN_TOKEN"
TOUR_CONFIRM="$(node -e 'console.log(new URL(process.env.TOUR_URL).hostname)')"
export TOUR_CONFIRM
node scripts/readme-tour.mjs
