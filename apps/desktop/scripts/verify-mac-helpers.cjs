const { execFileSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const path = require("node:path");

// Check the actual app, including local packages built outside the release workflow.
module.exports = async ({ electronPlatformName, appOutDir, packager }) => {
  if (electronPlatformName !== "darwin") return;
  const name = packager.appInfo.productFilename;
  const contents = path.join(appOutDir, `${name}.app`, "Contents");
  // Local builds may omit helpers unsupported by their SDK. Signed releases need all of them.
  const required = packager.config.forceCodeSigning;
  const binaries = ["speech", "point", "mac-apps", "mini-chat"]
    .map((helper) => path.join(contents, "Resources", helper, `rakazo-${helper}`))
    .filter((file) => required || existsSync(file));
  if (!binaries.length) return;
  const architectures = execFileSync("lipo", ["-archs", path.join(contents, "MacOS", name)], {
    encoding: "utf8",
  })
    .trim()
    .split(/\s+/);
  for (const binary of binaries) {
    for (const arch of architectures) execFileSync("lipo", [binary, "-verify_arch", arch]);
  }
};
