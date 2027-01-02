#!/bin/sh
# Clones the marketing pages from MARKETING_REPO into src/marketing when GITHUB_MARKETING_TOKEN is
# set. Without it the site builds the home page and docs alone, which production must never do.
set -eu

MARKETING_DIR="src/marketing"

# The edge middleware imports src/marketing-edge.ts; point it at the marketing pages' handler.
link_marketing_edge() {
  if [ -f "$MARKETING_DIR/edge.ts" ]; then
    printf '%s\n' "// Written by scripts/clone-marketing.sh." 'export { marketingEdge } from "./marketing/edge";' >src/marketing-edge.ts
    echo "Linked the marketing pages' edge handler."
  fi
}

if [ -z "${GITHUB_MARKETING_TOKEN:-}" ]; then
  if [ "${VERCEL_ENV:-}" = "production" ]; then
    echo "GITHUB_MARKETING_TOKEN is not set: refusing to deploy production without marketing pages." >&2
    exit 1
  fi
  echo "No GITHUB_MARKETING_TOKEN: building without marketing pages."
  exit 0
fi
: "${MARKETING_REPO:?Set MARKETING_REPO (owner/name) alongside GITHUB_MARKETING_TOKEN.}"
REPO="github.com/${MARKETING_REPO}.git"

if [ -d "$MARKETING_DIR" ]; then
  echo "$MARKETING_DIR already exists."
  link_marketing_edge
  exit 0
fi

ASKPASS="$(mktemp "${TMPDIR:-/tmp}/rakazo-git-askpass.XXXXXX")"
cleanup() { rm -f "$ASKPASS"; }
trap cleanup EXIT
cat >"$ASKPASS" <<'EOF'
#!/bin/sh
printf '%s\n' "$GITHUB_MARKETING_TOKEN"
EOF
chmod 700 "$ASKPASS"
(
  set +x
  GIT_ASKPASS="$ASKPASS" GIT_TERMINAL_PROMPT=0 git clone --quiet --depth 1 "https://x-access-token@${REPO}" "$MARKETING_DIR"
)
git -C "$MARKETING_DIR" remote set-url origin "https://${REPO}"
echo "Cloned marketing pages into $MARKETING_DIR."
link_marketing_edge
