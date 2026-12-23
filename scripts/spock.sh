#!/bin/sh
# Runs spock over stratadb's specs (specs/*.spock), the way `npm run check`
# and CI do: with no arguments, `spock fmt --check specs` checks that every
# spec is formatted (`scripts/spock.sh fmt specs` formats them), then
# `spock check --quiet specs` checks every model against what it expects,
# the models of bugs included (a model named `proved` leaves a constant
# unbound, and is proved by induction for every value of it), and `spock
# trace` checks the recorded runs of the real code in specs/traces/ against
# their model; any arguments go to
# spock as they are (`scripts/spock.sh check specs/transfer.spock --model
# fixed`). The binary comes from scripts/tool.sh (a pinned release).

set -eu

cd "$(dirname "$0")/.."
bin="$(scripts/tool.sh spock)"

if [ "$#" -eq 0 ]; then
  "$bin" fmt --check specs
  "$bin" check --quiet specs
  # Runs of the real lease rules, recorded by test/kv/lease-trace.test.ts
  # (which fails when the code no longer runs as recorded): each must be a
  # behavior of the model, and together they take these actions.
  exec "$bin" trace specs/lease.spock specs/traces/lease/*.jsonl \
    --model traced --require-actions acquire,renew,release,write,tick
else
  exec "$bin" "$@"
fi
