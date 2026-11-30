// Lets builds reach a self-hosted server over http:// on the LAN. The JS gate
// (lib/api/endpoint.ts) refuses public hosts on release builds; dev builds and hosts
// listed at build time in EXPO_PUBLIC_DEV_PLAIN_HTTP_HOSTS allow them.
const { withAndroidManifest } = require("expo/config-plugins");

module.exports = function withLanCleartext(config) {
  return withAndroidManifest(config, (cfg) => {
    const app = cfg.modResults.manifest.application?.[0];
    if (app) app.$["android:usesCleartextTraffic"] = "true";
    return cfg;
  });
};
