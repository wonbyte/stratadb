#!/bin/sh
# Runs spock over stratadb's specs (specs/*.spock), the way `npm run check`
# and CI do. With no arguments: `spock fmt --check specs` checks that every
# spec is formatted (`scripts/spock.sh fmt specs` formats them); `spock
# check` checks every model against what it expects, the models of bugs
# included; `spock prove` proves the models named `proved` by induction
# (those that leave a constant unbound, for every value of it; `check` alone
# only searches one that binds them all); and `spock trace` checks the
# recorded runs of the real code in specs/traces/ against their model.
#
# `scripts/spock.sh proofs` (`npm run proofs`, a CI job of its own) runs the
# proofs that take too long for the check, specs/proofs/*.spock, each one a
# model of the spec of the same name; `scripts/spock.sh proofs transfer`
# runs one.
#
# Any other arguments go to spock as they are (`scripts/spock.sh check
# specs/transfer.spock --model fixed`). The binary comes from
# scripts/tool.sh (a pinned release).

set -eu

cd "$(dirname "$0")/.."
bin="$(scripts/tool.sh spock)"

if [ "$#" -eq 0 ]; then
  "$bin" fmt --check specs
  "$bin" check --quiet specs/*.spock
  "$bin" prove --quiet --filter " proved" --timeout 60 specs/*.spock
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
elif [ "$1" = proofs ]; then
  # A proof imports its spec (`use gc_batch { .. }`), and a module's name
  # takes no hyphen: so they run on a copy whose file names have none.
  copy="$(mktemp -d)"
  trap 'rm -rf "$copy"' EXIT
  mkdir "$copy/proofs"
  for spec in specs/*.spock specs/proofs/*.spock; do
    cp "$spec" "$copy/$(echo "${spec#specs/}" | tr - _)"
  done
  proofs="$copy/proofs"
  if [ "$#" -gt 1 ]; then
    proofs="$proofs/$(echo "$2" | tr - _).spock"
  fi
  # Four workers whatever the machine has: how the solver's work is split
  # decides whether it finishes (push stalls with two).
  "$bin" prove "$proofs" --root "$copy" --workers 4 --timeout 60
else
  exec "$bin" "$@"
fi
