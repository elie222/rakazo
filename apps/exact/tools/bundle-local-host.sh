#!/bin/bash
# Package a fresh copy, preserving Exact's signed build and generated workspace.
set -euo pipefail
source_app=${1:?Pass the built Rakazo Exact.app}
destination=${2:?Pass a new output .app path}
identity=${EXACT_IDENTITY:?Set EXACT_IDENTITY to the identity used for the Exact build}
[[ "$source_app" == /*.app && "$destination" == /*.app && ! -e "$destination" && ! -L "$destination" ]]
[[ $(/usr/libexec/PlistBuddy -c "Print CFBundleIdentifier" "$source_app/Contents/Info.plist") == com.rakazo.exact ]]
codesign --verify --strict --deep "$source_app"
cd "$(dirname "$0")/../../.."
node apps/desktop/scripts/build-native-host.mjs
work=$(mktemp -d "$(dirname "$destination")/exact-bundle.XXXXXX")
trap 'rm -rf "$work"' EXIT
app="$work/Rakazo Exact.app"
ditto "$source_app" "$app"
contents="$app/Contents"
host="$contents/Resources/native-host"
[[ ! -e "$host" && ! -L "$host" && ! -e "$contents/MacOS/rakazo-node" && ! -L "$contents/MacOS/rakazo-node" ]]
bash apps/blood-bot/bundle-node.sh "$contents"
bash apps/desktop/scripts/bundle-menu-chat.sh "$contents"
codesign --force --sign "$identity" --options runtime "$contents/MacOS/rakazo-menu-chat"
mkdir -p "$host/stack"
cp apps/desktop/build/native-host/{host.cjs,server-bundle.json} "$host/"
cp apps/desktop/build/native-host/stack/.env.images.example "$host/stack/"
codesign --force --sign "$identity" --preserve-metadata=identifier,entitlements,flags,runtime "$app"
codesign --verify --strict --deep "$app"
mv "$app" "$destination"
