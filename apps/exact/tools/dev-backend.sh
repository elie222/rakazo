#!/usr/bin/env bash
# A throwaway Rakazo API for developing this app: its own Postgres container, scripted bot
# replies, no model key, no billing. Ctrl-C stops the API; the container is removed with it.
#   apps/exact/tools/dev-backend.sh [--connectors] [port] [postgres-port] [container]
# The defaults are 3140, 54340 and rakazo-exact-dev-postgres; name others to run a second copy.
# --connectors adds offline app connectors, so Connect apps has a catalog: some apps connect at
# once, others answer with a sign-in address and connect when the app next checks.
set -euo pipefail

CONNECTORS=
if [ "${1:-}" = --connectors ]; then
  CONNECTORS=1
  shift
fi
PORT=${1:-3140}
PG_PORT=${2:-54340}
CONTAINER=${3:-rakazo-exact-dev-postgres}
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
DATA_DIR=$(mktemp -d "${TMPDIR:-/tmp}/rakazo-exact.XXXXXXXXXX")

CONTAINER_ID=
API_PID=
DEMO_PID=
cleanup() {
  trap '' INT TERM
  if [ -n "$DEMO_PID" ]; then kill -TERM -- "-$DEMO_PID" 2>/dev/null || true; fi
  if [ -n "$API_PID" ]; then kill -TERM -- "-$API_PID" 2>/dev/null || true; fi
  if [ -n "$DEMO_PID" ]; then wait "$DEMO_PID" 2>/dev/null || true; fi
  if [ -n "$API_PID" ]; then wait "$API_PID" 2>/dev/null || true; fi
  rm -rf "$DATA_DIR"
  if [ -n "$CONTAINER_ID" ]; then docker rm -f "$CONTAINER_ID" >/dev/null; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

CONTAINER_ID=$(docker create --name "$CONTAINER" -e POSTGRES_PASSWORD=dev -e POSTGRES_DB=rakazo_exact_dev \
  -p "127.0.0.1:$PG_PORT:5432" postgres:17)
docker start "$CONTAINER_ID" > /dev/null
until docker exec "$CONTAINER_ID" pg_isready -U postgres -d rakazo_exact_dev > /dev/null 2>&1; do sleep 0.5; done

export NODE_ENV=development
export DATABASE_URL="postgres://postgres:dev@127.0.0.1:$PG_PORT/rakazo_exact_dev"
export DATABASE_MIGRATION_URL="$DATABASE_URL"
export DATA_DIR
export AGENT_RUNTIME=scripted SANDBOX_PROVIDER=fake WAKEUP_DRIVER=memory
export CLOUD_AGENT_PROVIDER=emulator PAYMENT_WALLET_PROVIDER=emulator RAKAZO_LIVE_MODEL_CATALOG=off
export PHONE_CALLS_ENABLED=true
export SIGNUPS_ENABLED=true SIGNUP_ALLOWLIST=
export API_HOST=127.0.0.1 API_PORT="$PORT" API_URL="http://127.0.0.1:$PORT" BETTER_AUTH_URL="http://127.0.0.1:$PORT"
export WEB_ORIGIN=http://127.0.0.1:5173 RAKAZO_EXTRA_AUTH_ORIGINS=http://127.0.0.1:8765
export DEMO_ACCOUNT_EMAIL=demo@example.test DEMO_ACCOUNT_PASSWORD=demo-password-1234
export LOG_LEVEL=warn

cd "$ROOT"
pnpm db:migrate
# Give each job a process group so shutdown also reaches the processes it launches.
set -m
# The demo account the sign-in screen offers is created once the API answers.
(
  until curl -sf "http://127.0.0.1:$PORT/health" > /dev/null; do sleep 0.5; done
  curl -sf "http://127.0.0.1:$PORT/api/auth/sign-up/email" -H 'content-type: application/json' -H 'origin: rakazo://' \
    -d "{\"email\":\"$DEMO_ACCOUNT_EMAIL\",\"password\":\"$DEMO_ACCOUNT_PASSWORD\",\"name\":\"Demo\"}" > /dev/null
  echo "[dev-backend] http://127.0.0.1:$PORT is ready. Sign in with the demo account."
) &
DEMO_PID=$!
if [ -n "$CONNECTORS" ]; then
  export ENCRYPTION_KEY=dev-encryption-key-dev-encryption-key
  pnpm exec tsx packages/testkit/src/cli/emulated-connectors-api.ts &
else
  pnpm --filter @rakazo/api exec tsx src/index.ts &
fi
API_PID=$!
wait "$API_PID"
