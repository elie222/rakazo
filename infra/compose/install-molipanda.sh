#!/usr/bin/env bash
# Install and start MoliPanda v0.4.7 (pure-Rust anti-detect browser + Streamable-HTTP MCP server)
# as the default browser backend for Rakazo.
#
# Usage:
#   bash infra/compose/install-molipanda.sh
#
# Environment overrides:
#   MOLIPANDA_VERSION      Release tag to install (default: v0.4.7)
#   MOLIPANDA_INSTALL_DIR  Target binary directory (default: /usr/local/bin if writable/sudo, else ~/.local/bin)
#   MOLIPANDA_HOST         Bind address for Streamable-HTTP MCP (default: 0.0.0.0)
#   MOLIPANDA_PORT         Port for Streamable-HTTP MCP (default: 8765)
#   MOLIPANDA_PROFILE_DIR  Persistent profile directory (default: ~/.local/share/molipanda/profile)
#   MOLIPANDA_MCP_TOKEN    Optional Bearer token for HTTP MCP requests
set -Eeuo pipefail

MOLIPANDA_REPO="${MOLIPANDA_REPO:-gogibeta/molipanda}"
MOLIPANDA_VERSION="${MOLIPANDA_VERSION:-v0.4.7}"
MOLIPANDA_HOST="${MOLIPANDA_HOST:-0.0.0.0}"
MOLIPANDA_PORT="${MOLIPANDA_PORT:-8765}"
MOLIPANDA_PROFILE_DIR="${MOLIPANDA_PROFILE_DIR:-$HOME/.local/share/molipanda/profile}"

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
case "$OS" in
  linux) PLATFORM=linux ;;
  darwin) PLATFORM=macos ;;
  *) echo "Unsupported OS: $OS" >&2; exit 1 ;;
esac
case "$ARCH" in
  x86_64|amd64) TARGET_ARCH=x86_64 ;;
  aarch64|arm64) TARGET_ARCH=aarch64 ;;
  *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
esac

if [[ -z "${MOLIPANDA_INSTALL_DIR:-}" ]]; then
  if [[ -w /usr/local/bin ]] || command -v sudo >/dev/null 2>&1; then
    MOLIPANDA_INSTALL_DIR="/usr/local/bin"
  else
    MOLIPANDA_INSTALL_DIR="$HOME/.local/bin"
  fi
fi

install_bin() {
  local src="$1" dst="$2"
  mkdir -p "$(dirname "$dst")" 2>/dev/null || true
  if [[ -w "$(dirname "$dst")" ]]; then
    install -m 755 "$src" "$dst"
  else
    sudo install -m 755 "$src" "$dst"
  fi
}

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

if ! command -v molipanda >/dev/null 2>&1; then
  ASSET="molipanda-${PLATFORM}-${TARGET_ARCH}.tar.gz"
  URL="https://github.com/${MOLIPANDA_REPO}/releases/download/${MOLIPANDA_VERSION}/${ASSET}"
  echo "==> Installing MoliPanda ${MOLIPANDA_VERSION} (${PLATFORM}-${TARGET_ARCH})..."
  if curl -fsSL "$URL" -o "$TMP/$ASSET" && tar -xzf "$TMP/$ASSET" -C "$TMP"; then
    install_bin "$TMP/molipanda" "$MOLIPANDA_INSTALL_DIR/molipanda"
  elif command -v gh >/dev/null 2>&1; then
    gh release download "$MOLIPANDA_VERSION" -R "$MOLIPANDA_REPO" -p "$ASSET" -D "$TMP"
    tar -xzf "$TMP/$ASSET" -C "$TMP"
    install_bin "$TMP/molipanda" "$MOLIPANDA_INSTALL_DIR/molipanda"
  else
    echo "Failed to download ${URL}. If the release is private, authenticate with 'gh auth login' first." >&2
    exit 1
  fi
else
  echo "==> MoliPanda already installed: $(molipanda --version)"
fi

if ! command -v moli >/dev/null 2>&1; then
  MOLI_ASSET=""
  case "$PLATFORM/$TARGET_ARCH" in
    linux/x86_64)  MOLI_ASSET="moli-x86_64-unknown-linux-gnu.tar.gz" ;;
    linux/aarch64) MOLI_ASSET="moli-aarch64-unknown-linux-gnu.tar.gz" ;;
    macos/x86_64)  MOLI_ASSET="moli-x86_64-apple-darwin.tar.gz" ;;
    macos/aarch64) MOLI_ASSET="moli-aarch64-apple-darwin.tar.gz" ;;
  esac
  echo "==> Installing Moli browser engine (${MOLI_ASSET})..."
  curl -fsSL --retry 2 "https://github.com/lexmount/moli/releases/latest/download/${MOLI_ASSET}" -o "$TMP/moli.tar.gz"
  tar -xzf "$TMP/moli.tar.gz" -C "$TMP"
  MOLI_BIN="$(find "$TMP" -type f -name moli -perm -u+x | head -n 1)"
  [[ -n "$MOLI_BIN" ]] || { echo "Moli binary not found in archive" >&2; exit 1; }
  install_bin "$MOLI_BIN" "$MOLIPANDA_INSTALL_DIR/moli"
else
  echo "==> Moli engine already installed: $(command -v moli)"
fi

export PATH="$MOLIPANDA_INSTALL_DIR:$PATH"
echo "==> Setting up cfsolve and verifying MoliPanda..."
molipanda setup --install-cfsolve || echo "Note: cfsolve setup skipped; run 'molipanda setup --install-cfsolve' later if needed."
molipanda doctor

mkdir -p "$MOLIPANDA_PROFILE_DIR"
MOLIPANDA_BIN="$(command -v molipanda)"

if [[ "$PLATFORM" == "linux" ]] && [[ -d /run/systemd/system ]] && command -v sudo >/dev/null 2>&1; then
  echo "==> Installing and starting molipanda-mcp.service via systemd..."
  sudo tee /etc/systemd/system/molipanda-mcp.service >/dev/null << UNIT
[Unit]
Description=MoliPanda Streamable HTTP MCP Browser Server
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=${USER}
Environment=HOME=${HOME}
Environment=PATH=${MOLIPANDA_INSTALL_DIR}:/usr/local/bin:/usr/bin:/bin
${MOLIPANDA_MCP_TOKEN:+Environment=MOLIPANDA_MCP_TOKEN=${MOLIPANDA_MCP_TOKEN}}
ExecStart=${MOLIPANDA_BIN} --profile-dir ${MOLIPANDA_PROFILE_DIR} mcp --no-llm --host ${MOLIPANDA_HOST} --port ${MOLIPANDA_PORT}
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
  sudo systemctl daemon-reload
  sudo systemctl enable --now molipanda-mcp.service
else
  echo "==> Starting MoliPanda Streamable-HTTP MCP in background on ${MOLIPANDA_HOST}:${MOLIPANDA_PORT}..."
  pkill -f "molipanda.*mcp.*--port ${MOLIPANDA_PORT}" 2>/dev/null || true
  nohup "$MOLIPANDA_BIN" --profile-dir "$MOLIPANDA_PROFILE_DIR" mcp --no-llm --host "$MOLIPANDA_HOST" --port "$MOLIPANDA_PORT" >/tmp/molipanda-mcp.log 2>&1 </dev/null &
fi

for _ in $(seq 1 20); do
  if curl -sf "http://127.0.0.1:${MOLIPANDA_PORT}/health" >/dev/null 2>&1; then
    echo "==> MoliPanda MCP is ready:"
    curl -sS "http://127.0.0.1:${MOLIPANDA_PORT}/health"
    echo ""
    exit 0
  fi
  sleep 0.5
done

echo "MoliPanda MCP failed to become healthy on port ${MOLIPANDA_PORT}" >&2
exit 1
