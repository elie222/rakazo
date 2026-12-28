#!/bin/bash
set -euo pipefail

# The runtime uses glibc. Some packages also ship a musl build in the same directory.
# Load in one process so a broken shared library fails the image before it serves traffic.
find node_modules -type f -name '*.node' ! -path '*/musl_*/*' -print0 |
  xargs -0 node -e '
    if (process.argv.length < 2) throw new Error("No native addons found");
    for (const file of process.argv.slice(1)) {
      console.log("Loading", file);
      require("./" + file);
    }
  '
