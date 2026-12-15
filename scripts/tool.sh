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
    version=0.18.0
    url=https://github.com/leostera/spock/releases/download/v0.18.0
    case "$platform" in
      Linux/x86_64) sha=f7ae5ca79a7386361ebc39b60920ed438e6a8679867cfeaae2e8efba856f08ee ;;
      Linux/aarch64 | Linux/arm64) sha=a376ca271aed22c96e4f0fa9ac8600385dcd2c19b7c4e568f46ba27d8978a972 ;;
      Darwin/arm64) sha=cb3fd0a39edd98c1d041ace0ef5afedc836e6079f7145d88aea2ce55d37ec4c0 ;;
      Darwin/x86_64) sha=ba2502f7e40ccceae4c48b4b1503f4e3addae9ec8d038f0e507ed60f7f79dab5 ;;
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
