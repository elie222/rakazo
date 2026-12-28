#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
work=$(mktemp -d "${TMPDIR:?}/exact-host.XXXXXX")
trap 'rm -rf "$work"' EXIT
app="$work/LocalHostTests.app"
contents="$app/Contents"
host="$contents/Resources/native-host"
mkdir -p "$host/stack"
bash apps/blood-bot/bundle-node.sh "$contents"
xcrun swiftc -swift-version 5 apps/exact/{macos/modules/LocalHost,tests/LocalHostTests}.swift -o "$contents/MacOS/LocalHostTests"
cat > "$contents/Info.plist" <<'PLIST'
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>LocalHostTests</string>
<key>CFBundleIdentifier</key><string>com.rakazo.exact.local-host-tests</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
PLIST
touch "$host/server-bundle.json" "$host/stack/.env.images.example"
pnpm exec esbuild apps/desktop/src/main/this-computer/companion/host-fixture.ts --bundle --platform=node --target=node24 --outfile="$host/host.cjs"
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
"$contents/MacOS/LocalHostTests"
echo >> "$host/host.cjs"
"$contents/MacOS/LocalHostTests" tampered
