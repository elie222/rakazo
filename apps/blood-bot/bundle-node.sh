#!/bin/bash
# Stage the same signed arm64 Node runtime for Blood's local helpers.
set -euo pipefail
contents=${1:?Pass the app Contents directory}
node_path=$(command -v node)
requirement='anchor apple generic and identifier "node" and certificate leaf[subject.OU] = "HX7739G8FX"'
/usr/bin/codesign --verify --strict -R="$requirement" "$node_path"
if [[ $(env -i "$node_path" -p 'process.platform+":"+process.arch+":"+process.versions.node.split(".")[0]') != darwin:arm64:24 ]]; then
  echo "Use the signed arm64 Node 24 release for native helpers." >&2
  exit 1
fi
mkdir -p "$contents/MacOS"
cp "$node_path" "$contents/MacOS/rakazo-node"
/usr/bin/codesign --verify --strict -R="$requirement" "$contents/MacOS/rakazo-node"
