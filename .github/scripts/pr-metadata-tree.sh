#!/usr/bin/env bash
# Use the live target ref. The PR API's base.sha and the synthetic merge can lag independently.
set -euo pipefail

target="refs/heads/$1"
git check-ref-format "$target"
git fetch --no-tags --depth=2 origin "$target" "refs/pull/$PR_NUMBER/merge:refs/metadata/merge"
base=$(git rev-parse FETCH_HEAD)
merge=refs/metadata/merge
test "$(git rev-parse "$merge^2")" = "$PR_HEAD"
if [[ "$(git rev-parse "$merge^1")" == "$base" ]]; then
  tree=$(git rev-parse "$merge^{tree}")
else
  # Only a stale merge needs history. Merge objects without checking out any proposed files.
  git fetch --no-tags --unshallow origin "$base" "$PR_HEAD"
  tree=$(git merge-tree --write-tree "$base" "$PR_HEAD")
fi
echo "BASE_SHA=$base" >> "$GITHUB_ENV"
echo "PR_TREE=$tree" >> "$GITHUB_ENV"
echo "base=$base" >> "$GITHUB_OUTPUT"
