#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../.."

image=${1:-rakazo/projects-checks:local}
docker image inspect rakazo/computer:local >/dev/null
context=$(mktemp -d)
trap 'rm -rf "$context"' EXIT
bin="$context/usr-local/bin"
modules="$context/usr-local/lib/node_modules"
mkdir -p "$bin" "$modules"

node_bin=$(node -p 'process.execPath')
npm_dir=$(realpath "$(dirname "$node_bin")/../lib/node_modules/npm")
node -e '
  const semver = require(process.argv[1] + "/node_modules/semver");
  const range = require("./package.json").engines.node;
  if (process.platform !== "linux" || !semver.satisfies(process.version, range)) {
    throw new Error("Use Linux Node " + range);
  }
' "$npm_dir"
biome=$(node -p 'require("node:module").createRequire(require.resolve("@biomejs/biome/package.json")).resolve("@biomejs/cli-linux-"+process.arch+"/biome")')
export pnpm_config_offline=true pnpm_config_pm_on_fail=ignore pnpm_config_verify_deps_before_run=false
pnpm_bin=$(pnpm exec node -p 'require("node:fs").realpathSync(process.env.npm_execpath)')

install -m755 "$node_bin" "$bin/node"
install -m755 "$biome" "$bin/biome-real"
install -m755 infra/sandboxes/workspace-checks/biome "$bin/biome"
cp -a "$npm_dir" "$modules/npm"
case "$pnpm_bin" in
  */bin/pnpm.cjs|*/bin/pnpm.mjs)
    cp -a "$(dirname "$pnpm_bin")/.." "$modules/pnpm"
    ln -s "../lib/node_modules/pnpm/bin/${pnpm_bin##*/}" "$bin/pnpm"
    ;;
  *) install -m755 "$pnpm_bin" "$bin/pnpm" ;;
esac
chmod -R a+rX "$context/usr-local"

docker build --pull=false --network=none -t "$image" \
  --build-arg "NODE_VERSION=$(node -v)" \
  --build-arg "PNPM_VERSION=$(node -p 'require("./package.json").packageManager.split("@")[1]')" \
  --build-arg "BIOME_VERSION=$(node -p 'require("./package.json").devDependencies["@biomejs/biome"]')" \
  -f infra/sandboxes/workspace-checks/Dockerfile "$context"
