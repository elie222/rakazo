#!/usr/bin/env bash
# Installs the Rakazo desktop app on Linux for the current user, without root. Run it again to
# update, or with --uninstall to remove it.

set -Eeuo pipefail

readonly RELEASES="https://github.com/elie222/rakazo/releases"
# The key the app checks its own updates with (src/main/updates/linux-update-signature.ts).
readonly PUBLIC_KEY="-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAklTbtzcfz7ZoFLioFRxwpa97Zs/N4/8oZNblx2Dfi/4=
-----END PUBLIC KEY-----"

staging=""
cleanup() {
  [[ -z "$staging" ]] || rm -rf -- "$staging"
}

fail() {
  echo "Rakazo install failed: $*" >&2
  exit 1
}

usage() {
  echo "Usage: bash install-linux.sh [--version <x.y.z>] or bash install-linux.sh --uninstall" >&2
  exit 2
}

download() {
  curl -fL --proto '=https' --retry 3 --retry-delay 2 "$@" || fail "could not download ${*: -1}."
}

# The signature covers a short message naming the version, the file and its SHA-512.
verify() {
  local image="$1" version="$2" sum
  sum=$(sha512sum <"$image")
  printf '%s\n' "$PUBLIC_KEY" >"$staging/key.pem"
  printf 'rakazo-linux-update-v1\n%s\n%s\n%s\n' "$version" "${image##*/}" "${sum%% *}" >"$staging/message"
  openssl base64 -d -A -in "$image.sig" -out "$staging/signature" &&
    openssl pkeyutl -verify -rawin -pubin -inkey "$staging/key.pem" \
      -in "$staging/message" -sigfile "$staging/signature" >/dev/null
}

# Asks the AppImage to mount itself, which needs the FUSE 2 library, its helper and the device.
can_mount() {
  local mountpoint=""
  read -r mountpoint < <(timeout 5 "$1" --appimage-mount 2>/dev/null) || true
  [[ "$mountpoint" == /* ]]
}

# An open unpacked app still reads its files, so they cannot be replaced or removed under it.
require_closed() {
  local exe
  for exe in /proc/[0-9]*/exe; do
    [[ ! "$exe" -ef "$1/app/rakazo" ]] || fail "Rakazo is open. Quit it, then run this script again."
  done
}

main() {
  local uninstall=false version="" base="${RAKAZO_DOWNLOAD_BASE:-}"
  while (($#)); do
    case "$1" in
      --uninstall) uninstall=true ;;
      --version)
        (($# > 1)) || usage
        version="${2#v}"
        [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage
        shift
        ;;
      *) usage ;;
    esac
    shift
  done

  local data="${XDG_DATA_HOME:-}"
  [[ "$data" == /* ]] || data="${HOME:?}/.local/share"
  local dir="$data/rakazo-desktop"
  # The app looks for an entry with this exact name when it registers rakazo:// links at launch.
  local entry="$data/applications/rakazo.desktop"

  require_closed "$dir"
  if [[ "$uninstall" == true ]]; then
    if grep -qsF "$dir/rakazo" "$entry"; then rm -f -- "$entry"; fi
    rm -rf -- "$dir"
    update-desktop-database "$data/applications" >/dev/null 2>&1 || true
    echo "Removed the Rakazo app. Your settings are still in ${XDG_CONFIG_HOME:-$HOME/.config}/Rakazo."
    return
  fi

  [[ "$(uname -s)" == Linux ]] || fail "this script installs the Linux app only."
  [[ "$(uname -m)" == x86_64 ]] || fail "the Linux app is built for x86_64 only, and this computer is $(uname -m)."
  case "$dir" in
    *[\"\`\$\\%]* | *$'\n'*) fail "cannot write a launcher for the folder $dir." ;;
  esac
  local tool
  for tool in curl openssl sha512sum timeout; do
    command -v "$tool" >/dev/null 2>&1 || fail "'$tool' is required."
  done
  [[ "$(openssl version)" =~ ^OpenSSL\ ([3-9]|[1-9][0-9]) ]] ||
    fail "checking the download needs OpenSSL 3 or later."
  while [[ "$base" == */ ]]; do base="${base%/}"; done
  [[ -z "$base" || "$base" == https://* ]] || fail "RAKAZO_DOWNLOAD_BASE must use https."

  mkdir -p "$dir" "$data/applications"
  staging=$(mktemp -d "$dir/.install.XXXXXX")
  trap cleanup EXIT

  if [[ -z "$version" ]]; then
    # The feed the app itself reads to find updates.
    download -sS -o "$staging/latest-linux.yml" "${base:-$RELEASES/latest/download}/latest-linux.yml"
    version=$(sed -nE 's/^version: *([0-9]+\.[0-9]+\.[0-9]+)[[:space:]]*$/\1/p' "$staging/latest-linux.yml")
    [[ -n "$version" ]] || fail "could not read the newest version."
  fi
  base="${base:-$RELEASES/download/v$version}"
  local image="$staging/Rakazo-$version.AppImage"
  echo "Downloading Rakazo $version..."
  download -sS -o "$image.sig" "$base/${image##*/}.sig"
  download --progress-bar -o "$image" "$base/${image##*/}"
  verify "$image" "$version" || fail "the download's signature is not valid, so nothing was installed."
  chmod +x "$image"

  local icon=usr/share/icons/hicolor/1024x1024/apps/rakazo.png unpacked=false
  if can_mount "$image"; then
    (cd "$staging" && "$image" --appimage-extract "$icon" >/dev/null) || fail "could not unpack the icon."
  else
    unpacked=true
    (cd "$staging" && "$image" --appimage-extract >/dev/null) || fail "could not unpack the app."
    # An unpacked app cannot replace itself, so its updater is off. APPIMAGE is the command the app
    # puts in the launchers it writes for pages.
    cat >"$staging/launch" <<'LAUNCH'
#!/bin/sh
here=$(dirname "$(readlink -f "$0")")
export APPDIR="$here/app" APPIMAGE="$here/rakazo" RAKAZO_DISABLE_AUTO_UPDATE=1
exec "$APPDIR/AppRun" "$@"
LAUNCH
    chmod +x "$staging/launch"
    image="$staging/launch"
  fi

  require_closed "$dir"
  cp -- "$staging/squashfs-root/$icon" "$dir/rakazo.png"
  rm -rf -- "$dir/app"
  if [[ "$unpacked" == true ]]; then mv -- "$staging/squashfs-root" "$dir/app"; fi
  # No version in the name: in-app updates then replace this file where it is.
  mv -f -- "$image" "$dir/rakazo"

  cat >"$staging/entry" <<ENTRY
[Desktop Entry]
Type=Application
Name=Rakazo
Exec="$dir/rakazo" %U
Icon=$dir/rakazo.png
StartupWMClass=rakazo
MimeType=x-scheme-handler/rakazo;
Categories=Utility;
Terminal=false
ENTRY
  mv -f -- "$staging/entry" "$entry"
  update-desktop-database "$data/applications" >/dev/null 2>&1 || true

  echo "Installed Rakazo $version. Open it from your applications, or run: $dir/rakazo"
  if [[ "$unpacked" == true ]]; then
    echo "FUSE 2 is not available here, so the app does not update itself. Run this script again to update."
  fi
}

main "$@"
