// Builds the libtailscale static library for the rakazo-tailscale module before CocoaPods links
// it. The script caches the result by libtailscale commit and Go version.
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { withDangerousMod } = require("expo/config-plugins");

const BUILD_SCRIPT = path.join(
  __dirname,
  "../modules/rakazo-tailscale/scripts/build-libtailscale.sh",
);

module.exports = function withTailscale(config) {
  return withDangerousMod(config, [
    "ios",
    (cfg) => {
      execFileSync(BUILD_SCRIPT, { stdio: ["ignore", "ignore", "inherit"] });
      return cfg;
    },
  ]);
};
