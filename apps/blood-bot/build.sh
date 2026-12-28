#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
root=$(cd ../.. && pwd)
reader="$PWD/ReadAloud.swift"
assets=$root/packages/core/scripts/blood-bot-assets.mts
audio="$PWD/live-audio"
mobile="$root/apps/mobile/modules/rakazo-live-audio/ios"
audio_sources=("$mobile/LiveSpeechPlayer.swift" "$mobile/PCM16.swift" "$audio/LiveAudio.swift")
bundle="$PWD/build/Blood Bot.app/Contents"
if [[ ${1:-} == --verify ]]; then
  blood test
  blood check
  blood lint
  bundle="$PWD/build/Verify.app/Contents"
  stage=$(mktemp -d "${TMPDIR:?}/blood-verify.XXXXXX")
  trap 'rm -rf "$stage"' EXIT
  xcrun swiftc -swift-version 5 "${audio_sources[@]}" tests/LiveAudioTests.swift -o "$stage/audio-tests"
  "$stage/audio-tests"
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
xcrun swiftc -O -swift-version 5 "${audio_sources[@]}" "$audio/main.swift" \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$audio/Info.plist" \
  -o "$bundle/MacOS/rakazo-live-audio"
codesign --force --sign - "$bundle/MacOS/rakazo-live-audio"
bash "$root/apps/blood-bot/bundle-node.sh" "$bundle"
node "$root/apps/desktop/scripts/build-native-call.mjs" "$bundle/Resources/live-call.cjs"
blood build -o "$bundle/MacOS/BloodBot"
codesign --force --sign - "${bundle%/Contents}"
codesign --verify --strict --deep "${bundle%/Contents}"
