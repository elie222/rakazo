#!/bin/bash
# A fresh, loopback-only API for each development or verification session.
set -euo pipefail
cd "$(dirname "$0")/../.."
scratch=$(mktemp -d "${TMPDIR:?Set TMPDIR to your development scratch directory}/blood-bot.XXXXXX")
cleanup() {
  if [[ -f "$scratch/pg/postmaster.pid" ]]; then
    pg_ctl -D "$scratch/pg" -m fast -w stop || return
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
port=$(node -e 'const s = require("node:net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
password=$(openssl rand -hex 24)
printf '%s\n' "$password" > "$scratch/pass"
initdb -U fixture -D "$scratch/pg" --auth=scram-sha-256 --pwfile="$scratch/pass" --locale=C -E UTF8 > "$scratch/init.log"
pg_ctl -D "$scratch/pg" -l "$scratch/postgres.log" -o "-k '' -h 127.0.0.1 -p $port -F" -w start
unset CI_POSTGRES_URL
export DATABASE_MIGRATION_URL="postgres://fixture:$password@127.0.0.1:$port/postgres"
DATABASE_URL="postgres://client:$(openssl rand -hex 24)@127.0.0.1:$port/postgres"
export REALTIME_DATABASE_URL="$DATABASE_URL" DATA_DIR="$scratch/data"
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
ENCRYPTION_KEY=$(openssl rand -hex 32)
SCREEN_PROXY_SECRET=$(openssl rand -hex 32)
export DATABASE_URL BETTER_AUTH_SECRET ENCRYPTION_KEY SCREEN_PROXY_SECRET
pnpm db:migrate > "$scratch/migrate.log" || { tail "$scratch/migrate.log"; exit 1; }
unset DATABASE_MIGRATION_URL
pnpm exec tsx packages/testkit/src/blood-bot/local.ts "$@"
