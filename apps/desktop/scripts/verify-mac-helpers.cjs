const { execFileSync } = require("node:child_process");
const path = require("node:path");

// Check the actual app, including local packages built outside the release workflow.
module.exports = async ({ electronPlatformName, appOutDir, packager }) => {
  if (electronPlatformName !== "darwin") return;
  const name = packager.appInfo.productFilename;
  const contents = path.join(appOutDir, `${name}.app`, "Contents");
  const architectures = execFileSync("lipo", ["-archs", path.join(contents, "MacOS", name)], {
    encoding: "utf8",
  })
    .trim()
    .split(/\s+/);
  for (const helper of ["speech", "mac-apps"]) {
    const binary = path.join(contents, "Resources", helper, `rakazo-${helper}`);
    for (const arch of architectures) execFileSync("lipo", [binary, "-verify_arch", arch]);
  }
};
