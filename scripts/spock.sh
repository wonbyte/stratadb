#!/bin/sh
# Runs spock over stratadb's specs (specs/*.spock), the way `npm run check`
# and CI do: with no arguments, `spock fmt --check specs` checks that every
# spec is formatted (`scripts/spock.sh fmt specs` formats them), then
# `spock check --quiet specs` checks every model against what it expects,
# the models of bugs included; any arguments go to
# spock as they are (`scripts/spock.sh check specs/transfer.spock --model
# fixed`). The binary comes from scripts/tool.sh (a pinned release).

set -eu

cd "$(dirname "$0")/.."
bin="$(scripts/tool.sh spock)"

if [ "$#" -eq 0 ]; then
  "$bin" fmt --check specs
  exec "$bin" check --quiet specs
else
  exec "$bin" "$@"
fi
