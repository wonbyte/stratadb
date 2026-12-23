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
  # Runs of the real rules, recorded by test/kv/*-trace.test.ts (which
  # fail when the code no longer runs as recorded): each must be a
  # behavior of its model, and together they take these actions.
  "$bin" trace specs/lease.spock specs/traces/lease/*.jsonl \
    --model traced --require-actions acquire,renew,release,write,tick
  "$bin" trace specs/queue.spock specs/traces/queue/*.jsonl \
    --model traced --require-all-actions
  exec "$bin" trace specs/kv-idempotency.spock \
    specs/traces/kv-idempotency/*.jsonl --model traced \
    --require-actions single_write,keyed_call,begin,prepare,decide,give_up,commit,abort,finish
else
  exec "$bin" "$@"
fi
