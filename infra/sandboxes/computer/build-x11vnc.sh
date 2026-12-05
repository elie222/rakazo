#!/usr/bin/env bash
# Rebuild Debian's own x11vnc package with two patches, applied in this order, and
# leave it in /debs.
# - x11vnc-reuse-keycodes.patch: stock x11vnc puts a letter the keyboard lacks on
#   an empty key and never frees it, so once the empty keys ran out it dropped
#   every new letter, emoji or sign a person typed.
# - x11vnc-physical-keys.patch: x11vnc takes the physical key with each PC key
#   press, so Ctrl+C works whatever language the PC is set to. It stays off unless
#   X11VNC_PHYSICAL_KEYS turns it on.
# A Debian update to x11vnc that a patch no longer fits fails this build instead
# of shipping without it.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

usage="usage: build-x11vnc.sh REUSE_KEYCODES_PATCH PHYSICAL_KEYS_PATCH"
reuse_patch="${1:?$usage}"
physical_patch="${2:?$usage}"
sed -i 's/^Types: deb$/Types: deb deb-src/' /etc/apt/sources.list.d/debian.sources
apt-get update
apt-get install -y --no-install-recommends dpkg-dev
apt-get build-dep -y --no-install-recommends x11vnc
mkdir -p /build /debs
cd /build
apt-get source x11vnc
cd x11vnc-*/
cp "$reuse_patch" debian/patches/x11vnc-reuse-keycodes.patch
cp "$physical_patch" debian/patches/x11vnc-physical-keys.patch
printf '%s\n' x11vnc-reuse-keycodes.patch x11vnc-physical-keys.patch >>debian/patches/series
version="$(dpkg-parsechangelog -S Version)+rakazo2"
distribution="$(dpkg-parsechangelog -S Distribution)"
{
  printf 'x11vnc (%s) %s; urgency=medium\n\n' "$version" "$distribution"
  printf '  * Reuse added keycodes; send physical keys with their characters.\n\n'
  printf ' -- Rakazo computer image <root@localhost>  %s\n\n' "$(dpkg-parsechangelog -S Date)"
  cat debian/changelog
} >debian/changelog.new
mv debian/changelog.new debian/changelog
DEB_BUILD_OPTIONS=nocheck dpkg-buildpackage -b -us -uc
cp "../x11vnc_${version}_$(dpkg --print-architecture).deb" /debs/
