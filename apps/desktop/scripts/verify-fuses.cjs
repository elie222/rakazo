const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { FuseV1Options, getCurrentFuseWire } = require("@electron/fuses");
const { inspectable } = require("./inspectable-unsigned-build.cjs");

// Kept apart from `build.electronFuses` so removing that config fails the build.
// RunAsNode stays on: the native stack runs the server on this binary as Node. The NODE_OPTIONS
// fuse also strips NODE_EXTRA_CA_CERTS, which host commands and the server must keep.
const expected = (allowInspect) => ({
  [FuseV1Options.RunAsNode]: true,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: true,
  [FuseV1Options.EnableNodeCliInspectArguments]: allowInspect,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
});
const ENABLE = "1".charCodeAt(0);
const DISABLE = "0".charCodeAt(0);

async function verifyFuses(binary, allowInspect) {
  const wire = await getCurrentFuseWire(binary);
  const wrong = Object.entries(expected(allowInspect))
    .filter(([fuse, enabled]) => wire[fuse] !== (enabled ? ENABLE : DISABLE))
    .map(([fuse, enabled]) => `${FuseV1Options[fuse]} should be ${enabled ? "on" : "off"}`);
  if (wrong.length) throw new Error(`${binary}: ${wrong.join(", ")}`);
}

const adHocSigned = (app) =>
  spawnSync("codesign", ["-dv", app], { encoding: "utf8" }).stderr.includes("Signature=adhoc");

// Runs as `afterSign`; electron-builder flips fuses just before signing. Only an ad-hoc signed
// macOS test build may keep the inspect fuse on, whatever the environment says.
module.exports = async ({ electronPlatformName, appOutDir, packager }) => {
  const ext = electronPlatformName === "win32" ? "exe" : "app";
  const app = path.join(appOutDir, `${packager.appInfo.productFilename}.${ext}`);
  await verifyFuses(app, inspectable() && electronPlatformName === "darwin" && adHocSigned(app));
};

// Unsigned builds, such as Linux, skip `afterSign`; run `node verify-fuses.cjs <binary>` instead.
if (require.main === module) {
  verifyFuses(process.argv[2], false).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
