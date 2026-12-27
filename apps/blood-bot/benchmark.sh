#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
test -x /Applications/Rakazo.app/Contents/MacOS/Rakazo || { echo "Install Rakazo.app in Applications." >&2; exit 1; }
if [[ ${1:-} == --exact ]]; then
  : "${EXACT_MAC_BIN:?Set EXACT_MAC_BIN to the local Rakazo Exact development executable}"
  test -x "$EXACT_MAC_BIN"
fi
mkdir -p test-report/blood-bot
out=$(mktemp -d "$PWD/test-report/blood-bot/benchmark.XXXXXX")
echo "Paired benchmark $out"
run_client() {
  local client=$1 trial=$2 file=performance.json args=(--perf --paired)
  if [[ $client != blood ]]; then
    args+=("--$client")
    file=$client-performance.json
  fi
  echo "Run $trial of 3, $client"
  local source
  source=$(bash apps/blood-bot/local.sh "${args[@]}" | tee >(cat >&2) | sed -n 's/^Evidence //p')
  [[ -n $source ]] || { echo "Missing benchmark output." >&2; return 1; }
  if [[ $client == exact ]]; then cp "$source/end.png" "$out/exact-$trial.png"; fi
  cp "$source/$file" "$out/$client-$trial.json"
}
for trial in 1 2 3; do
  if [[ ${1:-} == --exact ]]; then
    clients=(blood electron exact)
    for slot in 0 1 2; do
      run_client "${clients[$(((trial + slot - 1) % 3))]}" "$trial"
    done
  elif [[ $trial == 2 ]]; then
    run_client electron "$trial"
    run_client blood "$trial"
  else
    run_client blood "$trial"
    run_client electron "$trial"
  fi
done
pnpm exec tsx packages/testkit/src/blood-bot/benchmark-report.ts "$out"
