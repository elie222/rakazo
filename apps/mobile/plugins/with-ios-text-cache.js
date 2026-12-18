const { withPodfileProperties } = require("expo/config-plugins");

// The prebuilt React Native framework would bypass the patched text measurement cache.
module.exports = (config) =>
  withPodfileProperties(config, (config) => {
    config.modResults["ios.buildReactNativeFromSource"] = "true";
    return config;
  });
