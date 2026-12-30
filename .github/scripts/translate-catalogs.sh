#!/usr/bin/env bash
# Fills the catalogs' empty entries, run from a checkout whose catalogs are already extracted.
#
#   translate-catalogs.sh prepare    keep the sync branch's translations, batch the gaps
#   translate-catalogs.sh translate  translate the batches with Claude (needs the CLI and token)
#
# Claude only reads a copy of main and returns JSON; catalog-gaps.ts writes each translation into
# an empty entry and skips any that breaks a placeholder. A batch that fails stays empty for the
# next run.
set -euo pipefail

BRANCH=i18n/catalog-sync
gaps=.agents/skills/translate/catalog-gaps.ts
work="$RUNNER_TEMP/translate"
locales=$(find packages/i18n/locales -mindepth 1 -maxdepth 1 -type d ! -name en -exec basename {} \; | sort)

prepare() {
  mkdir -p "$work/batches" "$work/results"
  # Keep what an earlier run already translated on the open catalog pull request.
  if git fetch --quiet --depth=1 origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" 2>/dev/null; then
    for locale in $locales; do
      git show "origin/$BRANCH:packages/i18n/locales/$locale/messages.po" > "$work/branch.po" 2>/dev/null &&
        node "$gaps" apply "$locale" "$work/branch.po"
    done
  fi
  for locale in $locales; do
    node "$gaps" list "$locale" |
      jq -c 'map({key, english, notes}) as $gaps | range(0; length; 60) | $gaps[.:. + 60]' |
      awk -v dir="$work/batches" -v locale="$locale" '{ print > (dir "/" locale "." NR ".json") }'
  done
  if [[ -n $(ls -A "$work/batches") ]]; then needed=true; else needed=false; fi
  echo "needed=$needed" >> "$GITHUB_OUTPUT"
}

translate_batch() {
  local batch=$1 name locale
  name=$(basename "$batch")
  locale=${name%%.*}
  if (($(date +%s) > deadline)); then
    echo "::warning::Out of time; $name waits for the next run."
    return
  fi
  (cd "$work/source" && CLAUDE_RESULT_FILE="$work/results/$name" timeout 300 \
    bash "$GITHUB_WORKSPACE/.github/scripts/run-claude-inference.sh" \
    --model claude-sonnet-5-5 --effort medium --max-turns 30 \
    --tools Read,Grep,Glob --disallowedTools 'mcp__*' \
    --append-system-prompt-file "$GITHUB_WORKSPACE/.github/prompts/translate-catalog.md" \
    --print "Translate these entries for the \`$locale\` catalog: $(cat "$batch")" \
    --json-schema '{"type":"object","additionalProperties":false,"required":["translations"],"properties":{"translations":{"type":"object","additionalProperties":{"type":"string"}}}}') ||
    echo "::warning::Translating $name failed; its strings stay untranslated until the next run."
}

translate() {
  if [[ -z ${CLAUDE_CODE_OAUTH_TOKEN:-} ]]; then
    echo "::notice::CLAUDE_CODE_OAUTH_TOKEN is not set; new strings stay in English."
    return
  fi
  # The model reads main's files, with the catalogs as this run has them so far for terms.
  mkdir -p "$work/source"
  git archive HEAD | tar -x -C "$work/source"
  for locale in $locales; do
    cp "packages/i18n/locales/$locale/messages.po" "$work/source/packages/i18n/locales/$locale/messages.po"
  done

  # Starts no batch after 20 minutes, so a stalled service still leaves time to publish.
  deadline=$(($(date +%s) + 1200))
  export -f translate_batch
  export work deadline
  # shellcheck disable=SC2016 # $1 expands in the child shell.
  find "$work/batches" -name '*.json' -print0 | xargs -0 -n 1 -P 6 bash -c 'translate_batch "$1"' _

  for result in "$work"/results/*.json; do
    [[ -e $result ]] || continue
    name=$(basename "$result")
    # Only the keys this batch asked for.
    jq --slurpfile batch "$work/batches/$name" \
      '.translations | with_entries(select(.key as $key | $batch[0] | any(.key == $key)))' \
      "$result" > "$work/apply.json"
    node "$gaps" apply "${name%%.*}" "$work/apply.json"
  done
  node "$gaps" check || true
}

case ${1:-} in
  prepare) prepare ;;
  translate) translate ;;
  *)
    echo "usage: translate-catalogs.sh prepare | translate" >&2
    exit 2
    ;;
esac
