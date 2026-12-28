#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
root=$(cd ../.. && pwd)
reader="$PWD/ReadAloud.swift"
assets=$root/packages/core/scripts/blood-bot-assets.mts
bundle="$PWD/build/Blood Bot.app/Contents"
if [[ ${1:-} == --verify ]]; then
  blood test
  blood check
  blood lint
  bundle="$PWD/build/Verify.app/Contents"
  stage=$(mktemp -d "${TMPDIR:?}/blood-verify.XXXXXX")
  trap 'rm -rf "$stage"' EXIT
  cp ./*.blood package.lock Info.plist "$stage"
  cp tests/verify.blood.in "$stage/driver.blood"
  cd "$stage"
fi
mkdir -p "$bundle/MacOS" "$bundle/Resources"
(cd "$root" && pnpm exec tsx "$assets" "$bundle/Resources")
cp Info.plist "$bundle/"
speech="$root/apps/desktop/native/speech"
helper="$bundle/MacOS/rakazo-speech"
xcrun swiftc -O -swift-version 5 "$speech"/*.swift \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$speech/Info.plist" \
  -o "$helper"
codesign --force --sign - "$helper"
xcrun swiftc -O -swift-version 5 "$reader" -o "$bundle/MacOS/rakazo-read-aloud"
codesign --force --sign - "$bundle/MacOS/rakazo-read-aloud"
blood build -o "$bundle/MacOS/BloodBot"
codesign --force --sign - "${bundle%/Contents}"
codesign --verify --strict --deep "${bundle%/Contents}"
