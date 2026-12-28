#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
root=$(cd ../.. && pwd)
reader="$PWD/ReadAloud.swift"
picker="$PWD/RegionPicker.swift"
assets=$root/packages/core/scripts/blood-bot-assets.mts
audio="$PWD/live-audio"
page="$PWD/PageReader.swift"
page_lists="$PWD/PageLists.swift"
mobile="$root/apps/mobile/modules/rakazo-live-audio/ios"
audio_sources=("$mobile/LiveSpeechPlayer.swift" "$mobile/PCM16.swift" "$audio/LiveAudio.swift")
bundle="$PWD/build/Blood Bot.app/Contents"
if [[ ${1:-} == --verify || ${1:-} == --verify-host ]]; then
  blood test
  picker="$PWD/tests/RegionFixture.swift"
  blood check
  blood lint
  bundle="$PWD/build/Verify.app/Contents"
  if [[ $1 == --verify-host ]]; then bundle="$PWD/build/VerifyHost.app/Contents"; fi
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
(cd "$root" && pnpm exec tsx packages/i18n/scripts/blood-meetings.mts "$bundle/Resources")
speech="$root/apps/desktop/native/speech"
xcrun swiftc -O -swift-version 5 "$root/apps/blood-bot/Region.swift" "$picker" -o "$bundle/MacOS/rakazo-region"
codesign --force --sign - "$bundle/MacOS/rakazo-region"
helper="$bundle/MacOS/rakazo-speech"
xcrun swiftc -O -swift-version 5 "$speech"/*.swift \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$speech/Info.plist" \
  -o "$helper"
codesign --force --sign - "$helper"
xcrun swiftc -O -swift-version 5 "$reader" -o "$bundle/MacOS/rakazo-read-aloud"
codesign --force --sign - "$bundle/MacOS/rakazo-read-aloud"
(cd "$root" && pnpm exec tsx packages/page-kit/scripts/blood-page.mts "$bundle/Resources/page.json")
if [[ ${1:-} == --verify || ${1:-} == --verify-host ]]; then
  (cd "$root" && pnpm exec tsx packages/page-kit/scripts/verify-blood-lists.mts "$bundle/Resources/page.json")
fi
xcrun swiftc -O -swift-version 5 "$page" "$page_lists" -o "$bundle/MacOS/rakazo-page"
codesign --force --sign - "$bundle/MacOS/rakazo-page"
xcrun swiftc -O -swift-version 5 "${audio_sources[@]}" "$audio/main.swift" \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$audio/Info.plist" \
  -o "$bundle/MacOS/rakazo-live-audio"
codesign --force --sign - "$bundle/MacOS/rakazo-live-audio"
bash "$root/apps/blood-bot/bundle-node.sh" "$bundle"
bash "$root/apps/desktop/scripts/bundle-menu-chat.sh" "$bundle"
xcrun swiftc -O -swift-version 5 "$root/apps/blood-bot/ProtectedInput.swift" -o "$bundle/MacOS/rakazo-protected-input"
codesign --force --sign - "$bundle/MacOS/rakazo-protected-input"
(cd "$root" && pnpm exec esbuild packages/core/scripts/blood-protected-input.mts --platform=node --conditions=development --bundle --outfile="$bundle/Resources/protected-input.cjs")
(cd "$root" && pnpm exec esbuild packages/core/scripts/blood-draft.mts --bundle --platform=node --conditions=development --target=node24 --outfile="$bundle/Resources/draft.cjs")
(cd "$root" && pnpm exec esbuild packages/core/scripts/blood-peer.mts --bundle --platform=node --conditions=development --target=node24 --outfile="$bundle/Resources/peer.cjs")
(cd "$root" && pnpm exec esbuild packages/core/scripts/blood-bot-routine-time.mts --bundle --platform=node --target=node24 --outfile="$bundle/Resources/routine-time.cjs")
node "$root/apps/desktop/scripts/build-native-call.mjs" "$bundle/Resources/live-call.cjs"
# An ordinary client can build without a release descriptor. Never keep an old
# host or its fixture in a later build that does not ship hosting.
host="$bundle/Resources/native-host"
rm -rf "$host"
if [[ ${1:-} == --verify-host ]]; then
  (cd "$root" && pnpm exec esbuild apps/desktop/src/main/this-computer/companion/host-fixture.ts --bundle --platform=node --target=node24 --outfile="$host/host-fixture.cjs")
elif [[ ${1:-} == --with-host || ( -z ${1:-} && -f "$root/apps/desktop/build/server-bundle.json" ) ]]; then
  node "$root/apps/desktop/scripts/build-native-host.mjs"
  mkdir -p "$host/stack"
  cp "$root/apps/desktop/build/native-host/"{host.cjs,server-bundle.json} "$host/"
  cp "$root/apps/desktop/build/native-host/stack/.env.images.example" "$host/stack/"
fi
blood build -o "$bundle/MacOS/BloodBot"
codesign --force --sign - "${bundle%/Contents}"
codesign --verify --strict --deep "${bundle%/Contents}"
if [[ ${1:-} == --verify || ${1:-} == --verify-host ]]; then
  "$bundle/MacOS/rakazo-node" "$root/apps/blood-bot/tests/protected-caller.cjs" "$bundle/MacOS/rakazo-protected-input"
fi
