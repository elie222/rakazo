#!/bin/bash
# Reuse Electron's controller, translations and Swift panel without an Electron runtime.
set -euo pipefail
contents=${1:?Pass the app Contents directory}
resources="$(cd "$contents/Resources" && pwd)"
cd "$(dirname "$0")/.."
mkdir -p "$resources/../MacOS" "$resources/app-icons"
cp assets/app-icons/QuickAskTemplate{,@2x}.png "$resources/app-icons/"
helper="$resources/../MacOS/rakazo-menu-chat"
xcrun swiftc -parse-as-library -O -swift-version 6 -target arm64-apple-macosx26.0 \
  -D NATIVE_MENU_CHAT native/mini-chat/*.swift native/menu-chat/StatusItem.swift -o "$helper"
codesign --force --sign - "$helper"
pnpm exec esbuild src/main/mini-chat/native-main.ts --platform=node --target=node24 --bundle \
  --format=cjs --conditions=development --outfile="$resources/menu-chat.cjs"
