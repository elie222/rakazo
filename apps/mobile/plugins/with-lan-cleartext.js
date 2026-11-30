// Lets builds reach a self-hosted server over http:// on the LAN. The JS gate
// (lib/api/endpoint.ts) still refuses public hosts on release builds; dev builds allow them.
const { withAndroidManifest } = require("expo/config-plugins");

module.exports = function withLanCleartext(config) {
  return withAndroidManifest(config, (cfg) => {
    const app = cfg.modResults.manifest.application?.[0];
    if (app) app.$["android:usesCleartextTraffic"] = "true";
    return cfg;
  });
};
