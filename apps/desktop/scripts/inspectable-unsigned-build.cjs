// Playwright drives Electron through `--inspect`, so builds that opt out of signing identity
// discovery for tests (the macOS screenshot job, the desktop benchmark) keep that fuse on.
// verify-fuses.cjs still fails any build signed with a real identity that has the fuse on.
const inspectable = () => process.env.CSC_IDENTITY_AUTO_DISCOVERY === "false";

module.exports = async ({ packager }) => {
  if (!inspectable()) return;
  packager.config.electronFuses = {
    ...packager.config.electronFuses,
    enableNodeCliInspectArguments: true,
  };
};
module.exports.inspectable = inspectable;
