#!/usr/bin/env bash
# Builds the Rust tinyasr C static/shared libraries for iOS (XCFramework) and Android (jniLibs)
# from a pinned commit of dkaraush/tinyasr (Apache-2.0).
#
# Usage:
#   ./scripts/build-native.sh ios
#   ./scripts/build-native.sh android
#   ./scripts/build-native.sh all
set -euo pipefail

TINYASR_REPO="https://github.com/dkaraush/tinyasr.git"
TINYASR_SHA="c2e03f26442ab2e4b9e14c3919a85eede2f86d84"

MODULE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BUILD_DIR="$MODULE_DIR/.build"
SRC_DIR="$BUILD_DIR/tinyasr"
TARGET="${1:-all}"

ensure_source() {
  mkdir -p "$BUILD_DIR"
  if [[ ! -d "$SRC_DIR/.git" ]]; then
    git clone --filter=blob:none --no-checkout "$TINYASR_REPO" "$SRC_DIR"
  fi
  git -C "$SRC_DIR" fetch --depth 1 origin "$TINYASR_SHA"
  git -C "$SRC_DIR" checkout --force "$TINYASR_SHA"
}

build_ios() {
  ensure_source
  rustup target add aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios
  (
    cd "$SRC_DIR"
    cargo build --release --features c-api --target aarch64-apple-ios
    cargo build --release --features c-api --target aarch64-apple-ios-sim
    cargo build --release --features c-api --target x86_64-apple-ios
  )
  local sim_dir="$BUILD_DIR/ios-sim"
  mkdir -p "$sim_dir"
  lipo -create \
    "$SRC_DIR/target/aarch64-apple-ios-sim/release/libtinyasr.a" \
    "$SRC_DIR/target/x86_64-apple-ios/release/libtinyasr.a" \
    -output "$sim_dir/libtinyasr.a"

  local headers_dir="$BUILD_DIR/headers"
  rm -rf "$headers_dir"
  mkdir -p "$headers_dir"
  cp "$SRC_DIR/include/tinyasr.h" "$headers_dir/tinyasr.h"
  cat > "$headers_dir/module.modulemap" <<'EOF'
module TinyAsrCore {
  header "tinyasr.h"
  export *
}
EOF

  local xcframework="$MODULE_DIR/ios/Frameworks/TinyAsrCore.xcframework"
  rm -rf "$xcframework"
  mkdir -p "$(dirname "$xcframework")"
  xcodebuild -create-xcframework \
    -library "$SRC_DIR/target/aarch64-apple-ios/release/libtinyasr.a" -headers "$headers_dir" \
    -library "$sim_dir/libtinyasr.a" -headers "$headers_dir" \
    -output "$xcframework"
  echo "Built $xcframework"
}

build_android() {
  ensure_source
  if ! command -v cargo-ndk >/dev/null 2>&1; then
    echo "Install cargo-ndk first: cargo install cargo-ndk" >&2
    exit 1
  fi
  rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
  local out_dir="$MODULE_DIR/android/src/main/jniLibs"
  mkdir -p "$out_dir"
  (
    cd "$SRC_DIR"
    cargo ndk -t arm64-v8a -t armeabi-v7a -t x86_64 --platform 24 \
      build --release --features c-api
    for pair in "arm64-v8a:aarch64-linux-android" "armeabi-v7a:armv7-linux-androideabi" "x86_64:x86_64-linux-android"; do
      abi="${pair%%:*}"
      triple="${pair##*:}"
      mkdir -p "$out_dir/$abi"
      cp "target/$triple/release/libtinyasr.a" "$out_dir/$abi/libtinyasr.a"
    done
  )
  echo "Built Android static libraries in $out_dir"
}

case "$TARGET" in
  ios) build_ios ;;
  android) build_android ;;
  all)
    build_ios
    build_android
    ;;
  *)
    echo "Usage: $0 [ios|android|all]" >&2
    exit 1
    ;;
esac
