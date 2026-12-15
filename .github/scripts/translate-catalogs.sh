#!/usr/bin/env bash
# Fills the catalogs' empty entries, run from a checkout whose catalogs are already extracted.
# Claude only reads a copy of main and returns JSON; catalog-gaps.ts writes each translation
# into an empty entry and skips any that breaks a placeholder. A batch that fails stays empty
# for the next run.
set -euo pipefail

BRANCH=i18n/catalog-sync
gaps=.agents/skills/translate/catalog-gaps.ts
work="$RUNNER_TEMP/translate"
mkdir -p "$work/batches" "$work/results"
locales=$(find packages/i18n/locales -mindepth 1 -maxdepth 1 -type d ! -name en -exec basename {} \; | sort)

# Keep what an earlier run already translated on the open catalog pull request.
if git fetch --quiet --depth=1 origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" 2>/dev/null; then
  for locale in $locales; do
    git show "origin/$BRANCH:packages/i18n/locales/$locale/messages.po" > "$work/branch.po" 2>/dev/null &&
      node "$gaps" apply "$locale" "$work/branch.po"
  done
fi

for locale in $locales; do
  node "$gaps" list "$locale" |
    jq -c 'map({key, msgid, notes}) | select(length > 0) | _nwise(60)' |
    awk -v dir="$work/batches" -v locale="$locale" '{ print > (dir "/" locale "." NR ".json") }'
done
if [[ -z $(ls -A "$work/batches") ]]; then
  echo "Nothing to translate."
  exit 0
fi
if [[ -z ${CLAUDE_CODE_OAUTH_TOKEN:-} ]]; then
  echo "::notice::CLAUDE_CODE_OAUTH_TOKEN is not set; new strings stay in English."
  exit 0
fi

npm install --prefix "$RUNNER_TEMP/claude-cli" --no-save --no-package-lock @anthropic-ai/claude-code@2.1.334
mkdir -p "$work/source"
git archive HEAD | tar -x -C "$work/source"

translate_batch() {
  local batch=$1 name locale
  name=$(basename "$batch")
  locale=${name%%.*}
  (cd "$work/source" && CLAUDE_RESULT_FILE="$work/results/$name" timeout 900 \
    bash "$GITHUB_WORKSPACE/.github/scripts/run-claude-inference.sh" \
    --model claude-sonnet-5-5 --effort medium --max-turns 30 \
    --tools Read,Grep,Glob --disallowedTools 'mcp__*' \
    --append-system-prompt-file "$GITHUB_WORKSPACE/.github/prompts/translate-catalog.md" \
    --print "Translate these entries for the \`$locale\` catalog: $(cat "$batch")" \
    --json-schema '{"type":"object","additionalProperties":false,"required":["translations"],"properties":{"translations":{"type":"object","additionalProperties":{"type":"string"}}}}') ||
    echo "::warning::Translating $name failed; its strings stay untranslated until the next run."
}
export -f translate_batch
export work
# shellcheck disable=SC2016 # $1 expands in the child shell.
find "$work/batches" -name '*.json' -print0 | xargs -0 -n 1 -P 6 bash -c 'translate_batch "$1"' _

for result in "$work"/results/*.json; do
  [[ -e $result ]] || continue
  name=$(basename "$result")
  jq '.translations' "$result" > "$work/apply.json"
  node "$gaps" apply "${name%%.*}" "$work/apply.json"
done
node "$gaps" check || true
