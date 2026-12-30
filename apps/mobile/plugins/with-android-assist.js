// Registers Android digital assistant intent filters so Rakazo appears in
// Settings -> Apps -> Default apps -> Digital assistant app.
const { withAndroidManifest } = require("expo/config-plugins");

const ASSIST_ACTIONS = [
  "android.intent.action.ASSIST",
  "android.intent.action.VOICE_ASSIST",
  "android.intent.action.VOICE_COMMAND",
];

function findMainActivity(manifest) {
  const app = manifest.application?.[0];
  if (!app) throw new Error("with-android-assist: the manifest has no <application>.");
  const activities = app.activity ?? [];
  const main =
    activities.find((activity) => activity.$?.["android:name"] === ".MainActivity") ??
    activities.find((activity) =>
      (activity["intent-filter"] ?? []).some((filter) =>
        (filter.action ?? []).some(
          (action) => action.$?.["android:name"] === "android.intent.action.MAIN",
        ),
      ),
    ) ??
    activities[0];
  if (!main) throw new Error("with-android-assist: the manifest has no <activity>.");
  return main;
}

function hasDefaultAction(activity, actionName) {
  return (activity["intent-filter"] ?? []).some((filter) => {
    const hasAction = (filter.action ?? []).some((item) => item.$?.["android:name"] === actionName);
    const hasDefault = (filter.category ?? []).some(
      (item) => item.$?.["android:name"] === "android.intent.category.DEFAULT",
    );
    return hasAction && hasDefault;
  });
}

function addAssistIntentFilters(manifest) {
  const activity = findMainActivity(manifest);
  activity["intent-filter"] ??= [];
  const missingActions = ASSIST_ACTIONS.filter((action) => !hasDefaultAction(activity, action));
  if (missingActions.length > 0) {
    activity["intent-filter"].push({
      action: missingActions.map((name) => ({ $: { "android:name": name } })),
      category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }],
    });
  }
  return manifest;
}

function withAndroidAssist(config) {
  return withAndroidManifest(config, (cfg) => {
    addAssistIntentFilters(cfg.modResults.manifest);
    return cfg;
  });
}

module.exports = withAndroidAssist;
module.exports.ASSIST_ACTIONS = ASSIST_ACTIONS;
module.exports.addAssistIntentFilters = addAssistIntentFilters;
