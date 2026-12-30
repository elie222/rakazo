#!/usr/bin/env bash
set -euo pipefail

patch=$1
here=$(cd "$(dirname "$0")" && pwd)
# Inspect in a temporary index before changing any checkout files.
export GIT_INDEX_FILE="$RUNNER_TEMP/dependency-update.index"
git read-tree HEAD
git apply --cached "$patch"
git diff --cached --name-only --no-renames -z > "$RUNNER_TEMP/dependency-update.paths"
while IFS= read -r -d '' file; do
  case "$file" in
    .github|.github/*|.agents|.agents/*|.codex|.codex/*|.claude|.claude/*|\
    AGENTS.md|*/AGENTS.md|CLAUDE.md|*/CLAUDE.md|SKILL.md|*/SKILL.md|.env*|*/.env*|\
    .pnpmfile.cjs|*/.pnpmfile.cjs|pnpm-workspace.yaml|*/pnpm-workspace.yaml|\
    patches|patches/*|*/patches|*/patches/*|.npmrc|*/.npmrc)
      echo "::error::Dependency patch touches workflows, instructions, environment files, or install-time hooks."
      exit 1 ;;
  esac
  # A package.json may gain a bumped version, but not a script that runs during `pnpm install`, and
  # not a `pnpm` setting that changes what installs run.
  case "$file" in
    package.json|*/package.json)
      git show "HEAD:$file" > "$RUNNER_TEMP/dependency-update.base.json" 2>/dev/null || echo '{}' > "$RUNNER_TEMP/dependency-update.base.json"
      git show ":$file" > "$RUNNER_TEMP/dependency-update.next.json" ||
        { echo "::error::$file is missing from the dependency patch."; exit 1; }
      node "$here/dependency-update-guard.mjs" "$RUNNER_TEMP/dependency-update.base.json" "$RUNNER_TEMP/dependency-update.next.json" "$file" ;;
  esac
done < "$RUNNER_TEMP/dependency-update.paths"
unset GIT_INDEX_FILE
git apply --index "$patch"
