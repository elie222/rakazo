#!/bin/sh
# Builds RakazoTailscale.xcframework (libtailscale as a static library for iOS devices and the
# simulator) from a pinned libtailscale commit with a pinned Go, copies it into ios/Frameworks, and
# writes THIRD_PARTY_NOTICES.txt there with the licence of every Go module linked into it.
# Small pinned patches in scripts/patches:
#   libtailscale-log-upload.patch   exports tailscale_set_log_upload(int)
#   tsnet-no-logs.patch             tsnet starts no log uploader in "no logs, no support" mode
#   tsnet-peerapi-in-netstack.patch the peer API listens only inside netstack, not on the phone's
#                                   network interfaces
# Usage: build-libtailscale.sh   (needs Xcode; downloads the pinned Go once; caches the result by
# commit, Go version and recipe)
set -eu

LIBTAILSCALE_REPO="https://github.com/tailscale/libtailscale.git"
LIBTAILSCALE_COMMIT="0f16785d72f382a7cc645cd4b79632bd95e6839c" # builds tailscale.com v1.104.5
GO_VERSION="1.27.4"
GO_SHA256_ARM64="91a44a2b8a716600ad94a4f143e156116620db8828086a6e3602291be9bd0bb4"
GO_SHA256_AMD64="2b799377704ef12db39bd254995d5c348c9cc8d86562ca817724390e56c38f43"

here="$(cd "$(dirname "$0")/.." && pwd)"
frameworks="$here/ios/Frameworks"
cache_root="${RAKAZO_TAILSCALE_CACHE:-${XDG_CACHE_HOME:-$HOME/Library/Caches}/rakazo-tailscale}"
patches="$here/scripts/patches"

# Go's own release on every machine, so every machine builds the same bytes.
case "$(uname -m)" in
  arm64) go_arch=arm64 go_sum="$GO_SHA256_ARM64" ;;
  x86_64) go_arch=amd64 go_sum="$GO_SHA256_AMD64" ;;
  *) echo "build-libtailscale: no Go download for $(uname -m)" >&2; exit 1 ;;
esac
goroot="$cache_root/go$GO_VERSION-$go_arch"
if [ ! -x "$goroot/bin/go" ]; then
  archive="$(mktemp)"
  curl -fsSL "https://go.dev/dl/go$GO_VERSION.darwin-$go_arch.tar.gz" -o "$archive"
  echo "$go_sum  $archive" | shasum -a 256 -c - >/dev/null ||
    { echo "build-libtailscale: Go download checksum mismatch" >&2; rm -f "$archive"; exit 1; }
  rm -rf "$goroot.tmp" && mkdir -p "$goroot.tmp"
  tar -xzf "$archive" -C "$goroot.tmp" --strip-components 1
  rm -f "$archive"
  rm -rf "$goroot" && mv "$goroot.tmp" "$goroot"
fi
PATH="$goroot/bin:$PATH" GOROOT="$goroot"
export PATH GOROOT

# A change to this script or a patch builds again.
recipe="$(cat "$0" "$patches"/*.patch | shasum -a 256 | cut -c1-12)"
cached="$cache_root/$LIBTAILSCALE_COMMIT-go$GO_VERSION-$recipe"

if [ ! -d "$cached" ]; then
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  src="$work/libtailscale"
  git init -q "$src"
  git -C "$src" fetch -q --depth 1 "$LIBTAILSCALE_REPO" "$LIBTAILSCALE_COMMIT"
  git -C "$src" checkout -q FETCH_HEAD
  git -C "$src" apply "$patches/libtailscale-log-upload.patch"
  # Build against a patched copy of the tailscale.com version libtailscale pins.
  ts_dir="$(cd "$src" && GOTOOLCHAIN=local go mod download tailscale.com && GOTOOLCHAIN=local go list -m -f '{{.Dir}}' tailscale.com)"
  cp -R "$ts_dir" "$work/tailscale.com"
  chmod -R u+w "$work/tailscale.com"
  for patch in "$patches"/tsnet-*.patch; do (cd "$work/tailscale.com" && git apply "$patch"); done
  (cd "$src" && go mod edit -replace tailscale.com=../tailscale.com)
  # No local paths, VCS stamps or build IDs in the shipped binary. The same go build as
  # libtailscale's Makefile targets, with those flags added.
  export CGO_ENABLED=1 GOTOOLCHAIN=local GOOS=ios ZERO_AR_DATE=1
  export CGO_CFLAGS="-O2 -g0 -ffile-prefix-map=$src=libtailscale"
  build() { # arch, compiler wrapper, output
    (cd "$src" && GOARCH="$1" CC="$src/swift/script/$2" \
      go build -trimpath -buildvcs=false -ldflags "-w -buildid=" -tags ios -buildmode=c-archive -o "$3") >&2
  }
  build arm64 clangwrap-ios.sh "$work/device.a"
  build arm64 clangwrap-ios-sim-arm.sh "$work/sim-arm64.a"
  build amd64 clangwrap-ios-sim-x86.sh "$work/sim-x86_64.a"
  # CocoaPods needs one library name in every slice.
  mkdir -p "$work/device" "$work/sim" "$work/include" "$work/out"
  cp "$work/device.a" "$work/device/libtailscale.a"
  lipo -create -output "$work/sim/libtailscale.a" "$work/sim-x86_64.a" "$work/sim-arm64.a"
  cp "$src/tailscale.h" "$work/include/tailscale.h"
  cat > "$work/include/module.modulemap" <<'MAP'
module RakazoTailscaleC {
  header "tailscale.h"
  export *
}
MAP
  xcodebuild -create-xcframework \
    -library "$work/device/libtailscale.a" -headers "$work/include" \
    -library "$work/sim/libtailscale.a" -headers "$work/include" \
    -output "$work/out/RakazoTailscale.xcframework" >&2
  # The licences the binary carries: Go's own and every module linked into the device library.
  notices="$work/out/THIRD_PARTY_NOTICES.txt"
  {
    echo "Built-in Tailscale links the following open-source software."
    printf '\n== Go %s ==\n\n' "$GO_VERSION"
    cat "$goroot/LICENSE"
    (cd "$src" && GOARCH=arm64 CC="$src/swift/script/clangwrap-ios.sh" go list -deps -tags ios \
      -f '{{with .Module}}{{.Path}}|{{.Version}}|{{.Dir}}{{end}}' . | sort -u) |
      while IFS='|' read -r module version dir; do
        [ -n "$module" ] || continue
        license="$(find "$dir" -maxdepth 1 \( -iname 'LICENSE*' -o -iname 'COPYING*' \) -type f | sort | head -n1)"
        [ -n "$license" ] || { echo "build-libtailscale: no licence file for $module" >&2; exit 1; }
        printf '\n== %s %s ==\n\n' "$module" "${version:-(libtailscale $LIBTAILSCALE_COMMIT)}"
        cat "$license"
      done
  } > "$notices"
  mkdir -p "$(dirname "$cached")"
  rm -rf "$cached"
  mv "$work/out" "$cached"
fi

mkdir -p "$frameworks"
rm -rf "$frameworks/RakazoTailscale.xcframework"
cp -R "$cached/RakazoTailscale.xcframework" "$frameworks/"
cp "$cached/THIRD_PARTY_NOTICES.txt" "$frameworks/"
echo "$frameworks/RakazoTailscale.xcframework"
