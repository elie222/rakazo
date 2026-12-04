#!/usr/bin/env bash
# Rebuild Debian's own x11vnc package with x11vnc-reuse-keycodes.patch and leave
# it in /debs. Stock x11vnc puts a letter the keyboard lacks on an empty key and
# never frees it, so once the empty keys ran out it dropped every new letter,
# emoji or sign a person typed. A Debian update to x11vnc that the patch no
# longer fits fails this build instead of shipping without it.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

patch_file="${1:?usage: build-x11vnc.sh PATCH}"
sed -i 's/^Types: deb$/Types: deb deb-src/' /etc/apt/sources.list.d/debian.sources
apt-get update
apt-get install -y --no-install-recommends dpkg-dev
apt-get build-dep -y --no-install-recommends x11vnc
mkdir -p /build /debs
cd /build
apt-get source x11vnc
cd x11vnc-*/
cp "$patch_file" debian/patches/x11vnc-reuse-keycodes.patch
echo x11vnc-reuse-keycodes.patch >>debian/patches/series
version="$(dpkg-parsechangelog -S Version)+rakazo1"
distribution="$(dpkg-parsechangelog -S Distribution)"
{
  printf 'x11vnc (%s) %s; urgency=medium\n\n' "$version" "$distribution"
  printf '  * Reuse added keycodes instead of dropping keystrokes.\n\n'
  printf ' -- Rakazo computer image <root@localhost>  %s\n\n' "$(dpkg-parsechangelog -S Date)"
  cat debian/changelog
} >debian/changelog.new
mv debian/changelog.new debian/changelog
DEB_BUILD_OPTIONS=nocheck dpkg-buildpackage -b -us -uc
cp "../x11vnc_${version}_$(dpkg --print-architecture).deb" /debs/
