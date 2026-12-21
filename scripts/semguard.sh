#!/bin/sh
# Runs semguard, stratadb's security rules (semguard.toml, .semguard/rules),
# the way `npm run check` and CI do: `scripts/semguard.sh check` checks the
# project and then that the rules still catch .semguard/fixture's
# examples, with the warning ratchet (scripts/semguard-ratchet.mjs) between.
# `scripts/semguard.sh baseline` accepts the packs' warnings as they are now,
# and refuses while any rule that denies is violated. Any other arguments go to semguard as they are. The binary
# comes from scripts/tool.sh (a pinned release).

set -eu

cd "$(dirname "$0")/.."
bin="$(scripts/tool.sh semguard)"

if [ "${1:-}" = check ] && [ "$#" -eq 1 ]; then
  "$bin" check --no-server
  SEMGUARD="$bin" node scripts/semguard-ratchet.mjs
  SEMGUARD="$bin" node scripts/semguard-fixture.mjs
elif [ "${1:-}" = baseline ] && [ "$#" -eq 1 ]; then
  SEMGUARD="$bin" node scripts/semguard-ratchet.mjs --update
else
  exec "$bin" "$@"
fi
