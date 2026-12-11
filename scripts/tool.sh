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
    version=0.8.0
    url=https://github.com/leostera/semguard/releases/download/v0.8
    case "$platform" in
      Linux/x86_64) sha=6767ea85fa9f48759029c7905f77a1cff9ac4d7bb482cd35b6e538631a7fca15 ;;
      Linux/aarch64 | Linux/arm64) sha=9ebc3874ebe8a658a9ab9bea1c306ee28a204e84416726c51e4f1320927aff4f ;;
      Darwin/arm64) sha=3170bb2cc4a25c52359beb16c2bd6d91b12fbb5700db9a6695e463e803bf1e37 ;;
      Darwin/x86_64) sha=fd0bce7baed86ac114cfe3a0a0c85aa8768c3826d0f7218c576f57e5bbdc7a90 ;;
      *) sha= ;;
    esac ;;
  spock)
    version=0.16.0
    url=https://github.com/leostera/spock/releases/download/v0.16.0
    case "$platform" in
      Linux/x86_64) sha=42a763ad81e02e09602b8cb2dfb3a19297e69ad5bd2b0f24a077dad1ea5f0b8d ;;
      Linux/aarch64 | Linux/arm64) sha=b561c9882210d56e11120732832b9d533ca60f95005ad021d92822e29278758f ;;
      Darwin/arm64) sha=026710743c053cb3920ae4b8332eafd1c7e1a08d5dd32957ae31d297b709d603 ;;
      Darwin/x86_64) sha=b255c9a00ba2876e3be99c6d8651d4dc16a2d9bd7de083a0fbfb543b8fedcc92 ;;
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
