#!/usr/bin/env bash
# Prints which CI areas a pull request's merge commit can affect, as GitHub step outputs.
# web: anything beyond the mobile app, the marketing site, docs/ and agent notes. e2e skips
# Exact, Compose, and the worker, which the E2E harness never launches.
# www: the marketing site, the docs/ it publishes, the workspace packages it imports
# (WWW_PACKAGES, kept equal to its dependencies by changed-areas.test.py), root config and CI.
# native: the desktop app, the computer, screen and sandbox adapters its native tests load, and
# core's desktop runtime. compose: the Compose files the Postgres upgrade drill copies. CI itself,
# the root manifest and the lockfile count for every area. Any other file, shared packages included, counts
# for web and e2e. all_packages: a change outside the workspace packages (root config, CI,
# scripts, infra, a package manifest) that typecheck and unit tests cannot trace through the package
# graph, so they run for every package; docs, agent notes and root markdown do not count. Every
# Dockerfile counts too: the host safeguard tests read all of them, so none may skip the gate.
# So do the test setup and stub files the root Vitest config loads for every package.
# unit_shards: the unit test shards to run, as a JSON list. Every shard when all_packages is set or
# a workspace package changed; one shard when only the marketing site or docs/ changed, which a few
# tests in other packages read; none otherwise. Renames count both paths.
set -euo pipefail

# A release pull request (branch release/vX.Y.Z) runs every suite.
if [[ "${HEAD_REF:-}" == release/v* ]]; then
  for area in web e2e www native compose computer_lifecycle database_models all_packages; do echo "$area=true"; done
  echo "unit_shards=[1,2,3,4]"
  exit 0
fi

# The workspace packages apps/www depends on, directly or through each other.
WWW_PACKAGES="contracts core ui-tokens ui-web"

files="$(git diff --no-renames --name-only HEAD^1 HEAD)"
web=false
e2e=false
www=false
native=false
compose=false
computer_lifecycle=false
database_models=false
all_packages=false
unit_packages=false
unit_site=false
while IFS= read -r file; do
  case "$file" in
    apps/api/src/account/ai-decisions*.ts | packages/adapters/src/runs/lifecycle/run-lifecycle.ts | \
      packages/adapters/src/runs/wakeups/run-wakeup.postgres.test.ts | packages/db/src/threads/events.ts | \
      packages/core/src/runs/run-state.ts | packages/core/src/node/model.test-support.ts | \
      scripts/formal-models/ai-consent.* | scripts/formal-models/run-lease.*)
      database_models=true ;;
  esac
  # Include the database suite itself before the unit-test shortcut below.
  case "$file" in
    apps/api/src/app.ts | apps/api/src/index.ts | apps/api/src/http/run-drain.postgres.test.ts | apps/worker/src/index.ts | \
      packages/adapters/src/runs/wakeups/run-wakeup.ts | packages/adapters/src/runs/turn/run-model-turn.ts | \
      packages/adapters/src/runs/lifecycle/run-drain.postgres.test.ts | packages/adapters/src/runs/lifecycle/run-attempt.ts | \
      packages/adapters/src/runs/lifecycle/run-lifecycle.ts | packages/adapters/src/runs/assembly/run-assembly-capabilities.ts | \
      packages/adapters/src/computers/computer-* | packages/adapters/src/providers/computer/boat/* | \
      packages/adapters/src/storage/home* | packages/adapters/src/storage/workspace-save-policy* | \
      packages/db/src/computers/* | packages/db/prisma/schema.prisma | packages/db/prisma/migrations/* | \
      apps/api/src/computers/* | apps/api/src/routes/computer.ts | packages/testkit/src/computers/computer-*.postgres.test.ts)
      computer_lifecycle=true ;;
  esac
  case "$file" in
    */Dockerfile*) all_packages=true ;;
    apps/*/package.json | packages/*/package.json | infra/*/package.json) all_packages=true ;;
    # vitest.config.ts loads these into every package's tests, which the package graph misses.
    packages/testkit/src/pin-test-env.ts | packages/testkit/src/lingui-core-macro.ts | \
      packages/testkit/src/lingui-react-macro.ts | \
      packages/chat-ui/src/native-test-stubs.tsx | \
      packages/chat-ui/src/enriched-markdown-test-stub.tsx | \
      packages/testkit/src/expo-secure-store.ts | \
      apps/desktop/src/electron-test-stub.ts | \
      apps/mobile/lib/navigation/expo-router-test-stub.tsx) all_packages=true ;;
    docs/* | apps/www/*) unit_site=true ;;
    # Packaged CLI README and checked-in example skills are real build/test inputs, not prose-only.
    apps/cli/README.md) unit_packages=true ;;
    examples/*) all_packages=true ;;
    # Markdown outside docs/, apps/www/, examples/, and apps/cli/README.md affects no code.
    *.md) continue ;;
    # E2E specs and helpers are checked by Web E2E and e2e/tsconfig.json, not unit tests;
    # keep fixtures in unit_packages because testkit reads apps/web/e2e/fixtures/app-marks.
    apps/web/e2e/fixtures/*) unit_packages=true ;;
    apps/web/e2e/*) ;;
    apps/*/* | packages/*/* | infra/sandboxes/supervisor/* | infra/updater/*) unit_packages=true ;;
    .agents/skills/pr-watch/* | .agents/skills/translate/*) all_packages=true ;;
    .agents/* | .claude/*) ;;
    # Repo checks run in every Lint and typecheck job. Workflows stay below: unit and script tests
    # read the release and publish workflows directly.
    scripts/checks/*) ;;
    */*) all_packages=true ;;
    *) all_packages=true ;;
  esac
  # Unit tests in workspace packages never change production bundles, E2E flows, or the marketing
  # site. Only the specific tests run by the macOS/Windows native-computer job still trigger native.
  case "$file" in
    packages/adapters/src/computers/host/host-computer.test.ts | \
      packages/adapters/src/storage/file-handle-path.test.ts | \
      packages/adapters/src/providers/computer/desktop/desktop-sandbox-command.test.ts | \
      packages/adapters/src/computers/screens/desktop-sandbox-paths.test.ts | \
      packages/adapters/src/providers/computer/desktop/desktop-workspace-cleanup.test.ts | \
      packages/adapters/src/computers/screens/computer-support.test.ts | \
      apps/desktop/src/main/this-computer/host-computer.test.ts | \
      apps/desktop/src/main/this-computer/host-screen.windows.test.ts)
      native=true
      continue
      ;;
    apps/*/*.test.ts | apps/*/*.test.tsx | apps/*/*.test.js | \
      packages/*/*.test.ts | packages/*/*.test.tsx | packages/*/*.test.js | \
      infra/*/*.test.ts | infra/*/*.test.tsx | infra/*/*.test.js)
      continue
      ;;
  esac
  case "$file" in
    .github/workflows/ci.yml | .github/workflows/test-suites.yml | .github/workflows/playwright.yml | .depot/workflows/* | .github/actions/setup-workspace/* | .github/actions/start-postgres/* | .github/scripts/changed-areas.sh | .github/scripts/restore-postgres-image.sh | pnpm-lock.yaml | package.json)
      native=true
      compose=true
      computer_lifecycle=true
      database_models=true
      www=true
      all_packages=true
      ;;
    apps/desktop/* | scripts/pnpm*.mjs | scripts/setup-worktree*.mjs | \
      packages/adapter-kit/* | packages/core/src/node/* | \
      packages/adapters/src/computers/* | \
      packages/adapters/src/providers/computer/desktop/* | \
      packages/adapters/src/providers/computer/local-vm/* | \
      packages/adapters/src/providers/computer/wuying/wuying-screen-policy.ts | \
      packages/adapters/src/storage/home* | \
      packages/adapters/src/browser/page-browser* | packages/adapters/src/storage/file-handle-path* | \
      packages/adapters/src/storage/workspace-save-*)
      native=true
      ;;
    # What the desktop app's native stack runs from the server bundle (the Windows package check).
    packages/db/src/database/deferred-migrations.ts | apps/api/src/cli/migrate-database.ts | \
      scripts/build-server.mjs | scripts/build-server-bundle.mjs)
      native=true
      ;;
    infra/compose/*) compose=true ;;
  esac
  case "$file" in
    apps/www/* | docs/*) www=true ;;
    packages/*)
      package="${file#packages/}"
      if [[ " ${WWW_PACKAGES} " == *" ${package%%/*} "* ]]; then www=true; fi
      ;;
    */* | *.md) ;;
    # Root config every app builds with.
    *) www=true ;;
  esac
  case "$file" in
    apps/*/package.json | packages/*/package.json) ;;
    .agents/* | .claude/* | apps/mobile/*) continue ;;
    # The production build checks the bundle budget; the other repo checks run on every pull request.
    scripts/checks/bundle-size*) web=true; continue ;;
    scripts/checks/*) continue ;;
    # Other workflows build or run nothing the product suites test; their own tests run above.
    .github/workflows/ci.yml | .github/workflows/test-suites.yml | .github/workflows/playwright.yml) ;;
    .github/workflows/*) continue ;;
    apps/www/* | docs/*) continue ;;
    apps/web/e2e/*)
      e2e=true
      continue
      ;;
    apps/web/* | packages/ui-web/* | packages/chat-ui/* | packages/i18n/locales/en/*)
      web=true
      e2e=true
      continue
      ;;
    # Electron-only code, CLI packaging, and non-English catalogs still run builds but skip English browser smoke.
    apps/desktop/* | apps/cli/* | packages/i18n/locales/* | apps/exact/* | apps/worker/* | infra/compose/* | scripts/feature-map/*)
      web=true
      continue
      ;;
    packages/adapters/*) web=true; e2e=true; continue ;;
    */*) ;;
    *.md) continue ;;
  esac
  web=true
  e2e=true
done <<<"$files"
if [[ "$all_packages" == true || "$unit_packages" == true ]]; then
  unit_shards="[1,2,3,4]"
elif [[ "$unit_site" == true ]]; then
  unit_shards="[1]"
else
  unit_shards="[]"
fi
echo "web=$web"
echo "e2e=$e2e"
echo "www=$www"
echo "native=$native"
echo "compose=$compose"
echo "computer_lifecycle=$computer_lifecycle"
echo "database_models=$database_models"
echo "all_packages=$all_packages"
echo "unit_shards=$unit_shards"
