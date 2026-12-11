#!/usr/bin/env bash
# The check on the oldest Node.js that package.json's engines allow, or as
# close as ore CI comes: the Node.js 22 of the step image, which ore-ci's
# own Node.js (first on PATH) otherwise shadows. It installs on its own,
# from a fresh checkout, so no node_modules built by another Node.js is
# reused.
set -euo pipefail
PATH="$(printf '%s' "$PATH" | tr ':' '\n' | grep -vx '/opt/node/bin' | paste -sd: -)"
export PATH
node --version
case "$(node --version)" in
  v22.*) ;;
  *) echo "oldest-node: expected Node.js 22, found $(node --version)" >&2; exit 1 ;;
esac
npm ci
npm run check
