#!/bin/sh
# Installs the pinned agent-browser release into the given folder, checked against its sha256.
# The computer image, hosted computers and CI's page-browser tests all use it, so they run the
# same binary. A folder that already holds that binary is left as it is.
# The release binaries are byte-identical to the ones in the npm package, which carries
# SLSA provenance; bump the version and both hashes together.
set -eu
dest="${1:?usage: install-agent-browser.sh <folder>}"
version=0.45.1
case "$(uname -m)" in
  x86_64 | amd64) arch=x64; sha256=02a8212b11c45807eea77cee4dd3cd394f5b7574106d3b7f9d289fc23b934603 ;;
  aarch64 | arm64) arch=arm64; sha256=dfb777dc8730ed24ddbb9f832265307d3027c302660a04bd6c83f60fc7dc78c3 ;;
  *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac
if echo "$sha256  $dest/agent-browser" | sha256sum -c --status 2>/dev/null; then exit 0; fi
mkdir -p "$dest"
binary="$(mktemp)"
trap 'rm -f "$binary"' EXIT
# Release downloads sometimes answer 502/503/504 for a while. --retry repeats curl's transient
# answers (408, 429, 500, 502, 503, 504) and timeouts with a doubling wait (about 30 s in all),
# and works on old curl builds.
curl -fsSL --retry 5 \
  "https://github.com/vercel-labs/agent-browser/releases/download/v${version}/agent-browser-linux-${arch}" -o "$binary"
echo "$sha256  $binary" | sha256sum -c -
install -m 755 "$binary" "$dest/agent-browser"
"$dest/agent-browser" --version
