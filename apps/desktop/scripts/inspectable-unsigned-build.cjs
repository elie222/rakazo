// Playwright drives Electron through `--inspect`, so builds that opt out of signing identity
// discovery for tests (the macOS screenshot job, the desktop benchmark) keep that fuse on.
// Release builds never set this, and verify-fuses.cjs holds them to the fuse being off.
const inspectable = () => process.env.CSC_IDENTITY_AUTO_DISCOVERY === "false";

module.exports = async ({ packager }) => {
  if (!inspectable()) return;
  packager.config.electronFuses = {
    ...packager.config.electronFuses,
    enableNodeCliInspectArguments: true,
  };
};
module.exports.inspectable = inspectable;
