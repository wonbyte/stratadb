#!/bin/sh
# Prints the path of a checking tool's binary, fetching it first if need
# be: `scripts/tool.sh semguard` or `scripts/tool.sh spock`.
#
# Each comes from its GitHub release (one binary for this platform, a few
# MB, not its npm package's binaries for every platform), pinned to a
# version and to the SHA-256 of each archive below, and is kept in
# node_modules/.cache/<tool>/<version>. One already on PATH at that
# version is used instead. Messages go to stderr.

set -eu

tool="${1:?usage: scripts/tool.sh semguard|spock}"
platform="$(uname -s)/$(uname -m)"

case "$tool" in
  semguard)
    version=0.10.0
    url=https://github.com/leostera/semguard/releases/download/v0.10
    case "$platform" in
      Linux/x86_64) sha=eca1803086fc06c3fccca783fbfd2231b15f633a63871968414308dd0e113ac0 ;;
      Linux/aarch64 | Linux/arm64) sha=6781dc4fc52c6a1d9f702dc31fb77e74fb2b8e260231f26b85e14217b50f79fa ;;
      Darwin/arm64) sha=974ab57fcbb54842e68d6b5a6dbbe67e0c46be55607a5eda6b11ecb823bc6415 ;;
      Darwin/x86_64) sha=d75f1b50ee5980143440949949d1751e838ec6a296267a8b3c97ff4a3907429a ;;
      *) sha= ;;
    esac ;;
  spock)
    version=0.17.0
    url=https://github.com/leostera/spock/releases/download/v0.17.0
    case "$platform" in
      Linux/x86_64) sha=aca0698b14b9d3db33cedf60f9babd191cc1ec5ba91b149e6b2bdf4467de8cdf ;;
      Linux/aarch64 | Linux/arm64) sha=382fa79e240a6dbb99a0d6f525ba18fca232b80d0c6cc45562a3863aa36dd9d4 ;;
      Darwin/arm64) sha=12c13aac7c4b18f425ce9a47bf92a8a1def9c8650ec7e8726ff0f99a064a6b4a ;;
      Darwin/x86_64) sha=7e7fcb9389d6be071cc030da89c5d76e806f4d8900893c99fc1724eafff3070c ;;
      *) sha= ;;
    esac ;;
  *)
    echo "tool.sh: no such tool: $tool" >&2
    exit 2 ;;
esac

case "$platform" in
  Linux/x86_64) target=x86_64-unknown-linux-musl ;;
  Linux/aarch64 | Linux/arm64) target=aarch64-unknown-linux-musl ;;
  Darwin/arm64) target=aarch64-apple-darwin ;;
  Darwin/x86_64) target=x86_64-apple-darwin ;;
  *) target= ;;
esac
if [ -z "$sha" ] || [ -z "$target" ]; then
  echo "tool.sh: no $tool release for $platform" >&2
  exit 1
fi

if command -v "$tool" >/dev/null 2>&1 &&
  [ "$("$tool" --version 2>/dev/null)" = "$tool $version" ]; then
  command -v "$tool"
  exit 0
fi

cd "$(dirname "$0")/.."
dir="node_modules/.cache/$tool/$version"
bin="$PWD/$dir/$tool"
if [ ! -x "$bin" ]; then
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT INT TERM
  archive="$tool-$target.tar.gz"
  curl --fail --silent --show-error --location --retry 3 \
    --output "$work/$archive" "$url/$archive" >&2
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$work/$archive" | cut -d ' ' -f 1)"
  else
    actual="$(shasum -a 256 "$work/$archive" | cut -d ' ' -f 1)"
  fi
  if [ "$actual" != "$sha" ]; then
    echo "tool.sh: $archive's SHA-256 is $actual, expected $sha" >&2
    exit 1
  fi
  tar -xzf "$work/$archive" -C "$work"
  # semguard's archive holds a directory; spock's, the binary alone.
  found="$(find "$work" -type f -name "$tool" | head -n 1)"
  mkdir -p "$dir"
  install -m 0755 "$found" "$bin"
fi
echo "$bin"
