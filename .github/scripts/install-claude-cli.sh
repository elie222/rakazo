#!/usr/bin/env bash
# Installs the pinned Claude Code CLI under $RUNNER_TEMP/claude-cli. Newer npm skips install
# scripts it has not been told to allow, and the CLI's own script fetches its native binary, so
# it runs explicitly here, the same on every npm version.
set -euo pipefail

npm install --prefix "$RUNNER_TEMP/claude-cli" --no-save --no-package-lock --ignore-scripts \
  @anthropic-ai/claude-code@2.1.334
node "$RUNNER_TEMP/claude-cli/node_modules/@anthropic-ai/claude-code/install.cjs"
"$RUNNER_TEMP/claude-cli/node_modules/.bin/claude" --version
