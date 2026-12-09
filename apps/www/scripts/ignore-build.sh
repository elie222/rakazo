#!/bin/sh
# Vercel's ignored build step: exit 0 skips the deployment, exit 1 builds it.
# Only production builds, and only when something the site is built from changed.
set -u

if [ "${VERCEL_ENV:-}" != "production" ]; then
  echo "Skipping non-production deployment."
  exit 0
fi

previous="${VERCEL_GIT_PREVIOUS_SHA:-}"
current="${VERCEL_GIT_COMMIT_SHA:-HEAD}"
# A redeploy or deploy hook has no new commits to compare, so it always builds.
if [ -z "$previous" ] || [ "$previous" = "$current" ] || ! git cat-file -e "$previous^{commit}" 2>/dev/null; then
  exit 1
fi

# The marketing pages come from another repository, so its deploy hook arrives with no site
# changes here. Build when it has commits newer than the last deployed commit; when GitHub
# can't be asked, build rather than skip.
marketing_changed() {
  if [ -z "${GITHUB_MARKETING_TOKEN:-}" ] || [ -z "${MARKETING_REPO:-}" ]; then return 1; fi
  since="$(TZ=UTC git log -1 --date=format-local:%Y-%m-%dT%H:%M:%SZ --format=%cd "$previous")" || return 0
  if ! newer="$(curl -fsS --max-time 15 \
    -H "Authorization: Bearer ${GITHUB_MARKETING_TOKEN}" \
    -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/${MARKETING_REPO}/commits?sha=main&per_page=1&since=${since}" |
    node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => console.log(JSON.parse(s).length))')"; then
    echo "Could not ask GitHub about the marketing pages: building."
    return 0
  fi
  if [ "$newer" = "0" ]; then return 1; fi
  echo "Marketing pages changed since $previous."
}

cd "$(git rev-parse --show-toplevel)" || exit 1
if marketing_changed; then exit 1; fi
if git diff --quiet "$previous" "$current" -- \
  apps/www docs CHANGELOG.md \
  packages/contracts packages/core packages/ui-tokens packages/ui-web \
  package.json pnpm-lock.yaml pnpm-workspace.yaml patches turbo.json tsconfig.base.json; then
  echo "No changes the site is built from since $previous."
  exit 0
fi
exit 1
