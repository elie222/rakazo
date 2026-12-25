// Enable Gradle build caching and parallel execution, and give Kotlin/KSP enough metaspace
// for local Android dev builds and CI without patching gradle.properties after prebuild.
const { withGradleProperties } = require("expo/config-plugins");

function applyGradlePerf(properties) {
  const setProperty = (key, value) => {
    const existing = properties.find((item) => item.type === "property" && item.key === key);
    if (existing) existing.value = value;
    else properties.push({ type: "property", key, value });
  };

  setProperty("org.gradle.caching", "true");
  setProperty("org.gradle.parallel", "true");

  const jvmArgs = properties.find(
    (item) => item.type === "property" && item.key === "org.gradle.jvmargs",
  );
  if (jvmArgs && typeof jvmArgs.value === "string") {
    jvmArgs.value = jvmArgs.value.replace(/MaxMetaspaceSize=512m\b/, "MaxMetaspaceSize=1g");
  }
  return properties;
}

function withAndroidGradlePerf(config) {
  return withGradleProperties(config, (cfg) => {
    applyGradlePerf(cfg.modResults);
    return cfg;
  });
}

module.exports = withAndroidGradlePerf;
module.exports.applyGradlePerf = applyGradlePerf;
