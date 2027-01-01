#!/usr/bin/env bash
set -euo pipefail
umask 077
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${1:?usage: restore.sh backups/<stamp>}"
compose=(docker compose -f "$ROOT/infra/compose/docker-compose.yml")
# Compose resolves its default env file relative to the compose file, not the
# repo root; point it at the root .env when one exists (vars may also come
# from the environment, so its absence is not an error).
if [[ -f "$ROOT/.env" ]]; then compose=(docker compose --env-file "$ROOT/.env" -f "$ROOT/infra/compose/docker-compose.yml"); fi
[[ -f "$SRC/rakazo.sql" ]] || { echo "missing rakazo.sql" >&2; exit 1; }
[[ ! -L "$ROOT/data" && ( ! -e "$ROOT/data" || -d "$ROOT/data" ) ]] || {
  echo "data must be a directory, not a symlink" >&2
  exit 1
}
STAGE=""
STOP_ON_FAILURE=0
cleanup() {
  local status=$?
  trap - EXIT
  trap '' HUP INT TERM
  if (( STOP_ON_FAILURE )); then
    "${compose[@]}" stop api worker supervisor || true
  fi
  if [[ -n "$STAGE" ]]; then rm -rf -- "$STAGE" || true; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
if [[ -e "$SRC/homes.tgz" || -L "$SRC/homes.tgz" ]]; then
  STAGE="$(mktemp -d "$ROOT/.restore.XXXXXX")"
  tar -tzf "$SRC/homes.tgz" > "$STAGE/members"
  if [[ -s "$STAGE/members" ]]; then
    while IFS= read -r member; do
      case "$member" in
        data|data/*) ;;
        *) echo "homes archive contains a path outside data" >&2; exit 1 ;;
      esac
      case "/$member/" in
        */../*) echo "homes archive contains a parent path" >&2; exit 1 ;;
      esac
    done < "$STAGE/members"
    tar -xzf "$SRC/homes.tgz" -C "$STAGE"
    [[ ! -L "$STAGE/data" && -d "$STAGE/data" ]] || {
      echo "homes archive must contain a data directory, not a symlink" >&2
      exit 1
    }
    # Bot homes mount live into computers, so tools inside them create links. A link may
    # point around inside data, never out of it.
    data_root="$(realpath -m -- "$STAGE/data")"
    while IFS= read -r -d '' link; do
      target="$(readlink -- "$link")"
      resolved=""
      if [[ "$target" == /* ]] || ! resolved="$(realpath -m -- "$link" 2>/dev/null)" ||
        [[ "$resolved" != "$data_root" && "$resolved" != "$data_root/"* ]]; then
        echo "homes archive contains a link outside data" >&2
        exit 1
      fi
    done < <(find "$STAGE/data" -type l -print0)
    if [[ -n "$(find "$STAGE/data" \( ! -type f ! -type d ! -type l \) -print -quit)" ]]; then
      echo "homes archive contains a special file" >&2
      exit 1
    fi
  fi
fi
objects=""
header="$(head -n 1 "$SRC/rakazo.sql")"
if [[ "$header" == "-- rakazo-objects "* || -e "$SRC/objects" || -L "$SRC/objects" ]]; then
  [[ "$header" =~ ^--[[:space:]]rakazo-objects[[:space:]][a-f0-9]{64}$ && -d "$SRC/objects" && ! -L "$SRC/objects" ]] || {
    echo "Invalid or missing object backup" >&2
    exit 1
  }
  objects="${header##* }"
fi
STOP_ON_FAILURE=1
"${compose[@]}" stop api worker supervisor
# The worker can remove restored homes until their database rows are imported.
if [[ -n "$objects" ]]; then
  "${compose[@]}" run --rm --no-deps -T --user "$(id -u):$(id -g)" \
    -v "$(cd "$SRC" && pwd -P)/objects:/snapshot:ro" api node dist/cli/backup-objects.js restore "$objects"
fi
wait_for_postgres() {
  "${compose[@]}" up -d postgres || return $?
  local deadline=$((SECONDS + 60))
  until "${compose[@]}" exec -T postgres sh -c \
    'exec pg_isready -q -h 127.0.0.1 -t 1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' 2>/dev/null; do
    if (( SECONDS >= deadline )); then
      echo "Timed out waiting for Postgres after 60 seconds." >&2
      return 1
    fi
    sleep 1
  done
}
wait_for_postgres || {
  status=$?
  printf 'Postgres failed to become healthy. Check logs with:' >&2
  printf ' %q' "${compose[@]}" logs postgres >&2
  printf '\n' >&2
  exit "$status"
}
# Roles live outside the dump, and its grants name the runtime role. The API's
# start (its migration step) gives that role its login and grants afterwards.
"${compose[@]}" exec -T postgres sh -c 'exec psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"' sh --set=ON_ERROR_STOP=on -c \
  "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN CREATE ROLE rakazo_app NOLOGIN; END IF; END \$\$"
# Stop on SQL errors and roll back the dump before restoring files or starting
# the application. -f is required for psql's single-transaction mode.
"${compose[@]}" exec -T postgres sh -c 'exec psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"' sh \
  --set=ON_ERROR_STOP=on --single-transaction --file=- < "$SRC/rakazo.sql"
if [[ -n "$STAGE" && -d "$STAGE/data" ]]; then
  if [[ -e "$ROOT/data" ]]; then
    ROLLBACK="$(mktemp -d "$ROOT/data.rollback.XXXXXX")"
    mv "$ROOT/data" "$ROLLBACK/data"
    echo "Previous data preserved at $ROLLBACK/data"
  fi
  mv "$STAGE/data" "$ROOT/data"
fi
"${compose[@]}" up -d
STOP_ON_FAILURE=0
echo "Restore complete from $SRC"
