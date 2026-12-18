#!/usr/bin/env bash
set -euo pipefail

claude_home=$(mktemp -d "$RUNNER_TEMP/claude-home.XXXXXX")
trap 'rm -rf -- "$claude_home"' EXIT

# The model process needs only its inference credential. Keep its transcript
# and error output out of the workflow log when processing public submissions.
status=0
reply=$(env -i PATH="$PATH" HOME="$claude_home" CLAUDE_CODE_OAUTH_TOKEN="$CLAUDE_CODE_OAUTH_TOKEN" \
  "$RUNNER_TEMP/claude-cli/node_modules/.bin/claude" \
  --restricted --strict-mcp-config --permission-mode dontAsk --permission-prompts none \
  --no-session-persistence --output-format json "$@" 2>/dev/null) || status=$?
if (( status != 0 )); then
  # Only the CLI's own stop reason and HTTP status, never model or submission text.
  reason=$(jq -rs 'map(select(.type == "result"))[0] // {}
    | "\(.terminal_reason // "unknown")\(if .api_error_status then " \(.api_error_status)" else "" end)"' \
    <<< "$reply" 2>/dev/null) || reason=unknown
  echo "::error::Claude inference exited with status $status ($reason)" >&2
  exit "$status"
fi

if ! result=$(jq -cse 'select(length == 1) | .[0]
  | select(.type == "result" and .is_error == false) | .structured_output | objects' <<< "$reply" 2>/dev/null); then
  echo "::error::Claude inference did not return a structured result" >&2
  exit 1
fi
# Parallel callers and results too large for a step output name a file instead.
if [[ -n ${CLAUDE_RESULT_FILE:-} ]]; then
  printf '%s\n' "$result" > "$CLAUDE_RESULT_FILE"
else
  printf 'result=%s\n' "$result" >> "$GITHUB_OUTPUT"
fi
