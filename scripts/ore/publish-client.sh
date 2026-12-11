#!/usr/bin/env bash
# Publishes client/ to npm unless its version is out already. Runs on every
# push to main (ore CI has no path filters); a version that is published
# already makes this a no-op.
set -euo pipefail
npx tsc -p client
cd client
name=$(node -p 'require("./package.json").name')
version=$(node -p 'require("./package.json").version')
if npm view "$name@$version" version >/dev/null 2>&1; then
  echo "$name@$version is already published"
  exit 0
fi
# The token goes to a user config file readable only by this user, never
# a command line.
npmrc="$(mktemp)"
trap 'rm -f "$npmrc"' EXIT
chmod 600 "$npmrc"
printf '//registry.npmjs.org/:_authToken=%s\n' "$NPM_TOKEN" > "$npmrc"
NPM_CONFIG_USERCONFIG="$npmrc" npm publish --access public
