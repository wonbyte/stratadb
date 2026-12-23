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
    version=0.11.0
    url=https://github.com/leostera/semguard/releases/download/v0.11
    case "$platform" in
      Linux/x86_64) sha=5689f73c8351928634df1c2d0d3bec90dbe1f6509ef04c1c5a6f7450b4d11148 ;;
      Linux/aarch64 | Linux/arm64) sha=2e525bfce34b6c3de9ddfa84788bc8db04aa013b3c46e7d3b7adbc6d052e1eb1 ;;
      Darwin/arm64) sha=90fc6c81a859b7ee10d3918c148fc0a1c161a271da45b3b69505b7178766d0da ;;
      Darwin/x86_64) sha=64fddc5eb89cb9606cbbbe6516fd1a25228217c9a6734fde315d951f16b6a350 ;;
      *) sha= ;;
    esac ;;
  spock)
    version=0.20.0
    url=https://github.com/leostera/spock/releases/download/v0.20.0
    case "$platform" in
      Linux/x86_64) sha=1a340d6e62b2861c67018a0dba00c7e1afe1aaca6a65d5e81927e3b14e1d0151 ;;
      Linux/aarch64 | Linux/arm64) sha=910fc671e42103ea1623d83df58a1ee0df08b1677aef2236a6e3f6d60daf9fc0 ;;
      Darwin/arm64) sha=3de22befdc92687bcd90a7bc61b884babae7e89f07fba2b0e5b7a50f7125d84b ;;
      Darwin/x86_64) sha=3a9839ef5301e7b1cee0e3086492eef687cde2a7380cf34c754323db06cae3bd ;;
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
