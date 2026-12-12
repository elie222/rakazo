const fs = require("node:fs");
const path = require("node:path");
const { IOSConfig, withInfoPlist, withXcodeProject } = require("expo/config-plugins");
const { appGroup } = require("./app-group");
const { addPbxGroupWithOwnFiles } = require("./pbx-group");

const INTENTS = path.join(__dirname, "..", "ios-intents");
const WIDGETS = path.join(__dirname, "..", "ios-widgets");
const APP_FILES = [
  "RakazoIntents.swift",
  "VoiceMessageRecorder.swift",
  "VoiceMessageActivity.swift",
  "RakazoControlIntents.swift",
  "BotsSnapshot.swift",
];
const WIDGET_TARGET = "RakazoWidgets";
const NOTIFICATIONS = path.join(__dirname, "..", "modules", "rakazo-notifications", "ios");
const VOICE_CHAT = path.join(__dirname, "..", "modules", "rakazo-voice-chat", "ios");
const VOICE_CHAT_CONSTANTS = "VoiceChatControlConstants.swift";
const WIDGET_FILES = [
  "RakazoWidgets.swift",
  "WorkLiveActivity.swift",
  "VoiceMessageActivity.swift",
  "WorkActivityAttributes.swift",
  VOICE_CHAT_CONSTANTS,
  "BotsSnapshot.swift",
  "BotAvatar.swift",
  "BotsWidget.swift",
  "RakazoControls.swift",
  "RakazoControlIntents.swift",
];

/**
 * Adds the Shortcuts and Siri actions. App Intents must be compiled into the app target for
 * Shortcuts to find them, so the Swift files go there rather than into a local module's pod.
 * The app's default server is copied into Info.plist for a session that never chose one.
 *
 * The widget extension also draws the Bots widget and the Talk to Bot control. It reads the
 * bots the app saves in the App Group, which it shares with the share extension; both targets
 * read the group's name from the `RakazoAppGroup` Info.plist key written here. The control's
 * intent is compiled into the app too, since iOS may run it in either.
 *
 * Record Message shows a Live Activity while it listens, and the user's bots at work show
 * one. Both need a widget extension: each activity's attributes are compiled into the code
 * that starts it and into the widget, which draws it.
 */
function withAppIntents(config) {
  config = withInfoPlist(config, (config) => {
    const plist = config.modResults;
    plist.RakazoDefaultApiBase = process.env.EXPO_PUBLIC_API_URL ?? "http://127.0.0.1:3100";
    plist.RakazoAppGroup = appGroup(config);
    plist.NSSupportsLiveActivities = true;
    // Keeps the microphone, and so the app, running while a recorded message sends.
    plist.UIBackgroundModes = [...new Set([...(plist.UIBackgroundModes ?? []), "audio"])];
    return config;
  });

  return withXcodeProject(config, (config) => {
    const project = config.modResults;
    const root = config.modRequest.platformProjectRoot;
    const name = IOSConfig.XcodeUtils.getProjectName(config.modRequest.projectRoot);

    for (const file of APP_FILES) {
      fs.copyFileSync(path.join(INTENTS, file), path.join(root, name, file));
      const filepath = `${name}/${file}`;
      if (!project.hasFile(filepath)) {
        IOSConfig.XcodeUtils.addBuildSourceFileToGroup({ filepath, groupName: name, project });
      }
    }
    // Shared Talk to Bot control kind and App Group / Darwin handoff keys.
    fs.copyFileSync(
      path.join(VOICE_CHAT, VOICE_CHAT_CONSTANTS),
      path.join(root, name, VOICE_CHAT_CONSTANTS),
    );
    const voiceChatConstantsPath = `${name}/${VOICE_CHAT_CONSTANTS}`;
    if (!project.hasFile(voiceChatConstantsPath)) {
      IOSConfig.XcodeUtils.addBuildSourceFileToGroup({
        filepath: voiceChatConstantsPath,
        groupName: name,
        project,
      });
    }

    const widgetDir = path.join(root, WIDGET_TARGET);
    fs.cpSync(WIDGETS, widgetDir, { recursive: true });
    for (const file of [
      "VoiceMessageActivity.swift",
      "RakazoControlIntents.swift",
      "BotsSnapshot.swift",
    ]) {
      fs.copyFileSync(path.join(INTENTS, file), path.join(widgetDir, file));
    }
    // The notifications module starts the bots-at-work card; the widget draws it.
    fs.copyFileSync(
      path.join(NOTIFICATIONS, "WorkActivityAttributes.swift"),
      path.join(widgetDir, "WorkActivityAttributes.swift"),
    );
    fs.copyFileSync(
      path.join(VOICE_CHAT, VOICE_CHAT_CONSTANTS),
      path.join(widgetDir, VOICE_CHAT_CONSTANTS),
    );
    if (!project.pbxTargetByName(WIDGET_TARGET)) addWidgetTarget(config, project);
    // Also on an existing project, so a source added since its prebuild joins the widget.
    const widget = widgetTargetUuid(project);
    for (const filepath of WIDGET_FILES) {
      IOSConfig.XcodeUtils.addBuildSourceFileToGroup({
        filepath,
        groupName: WIDGET_TARGET,
        project,
        targetUuid: widget,
      });
    }
    fs.writeFileSync(
      path.join(widgetDir, `${WIDGET_TARGET}.entitlements`),
      widgetEntitlements(appGroup(config)),
    );
    setWidgetBuildSettings(config, project);
    return config;
  });
}

/** The widget target's id. Targets the xcode library adds keep their names in quotes. */
function widgetTargetUuid(project) {
  const targets = project.pbxNativeTargetSection();
  const uuid = Object.keys(targets).find(
    (key) => targets[key]?.name?.replaceAll?.('"', "") === WIDGET_TARGET,
  );
  if (!uuid) throw new Error(`The ${WIDGET_TARGET} target is missing.`);
  return uuid;
}

function addWidgetTarget(config, project) {
  // addTarget makes the app depend on the extension, which needs these sections to exist.
  const objects = project.hash.project.objects;
  objects.PBXTargetDependency ??= {};
  objects.PBXContainerItemProxy ??= {};
  const bundleId = `${config.ios?.bundleIdentifier}.widgets`;
  const target = project.addTarget(WIDGET_TARGET, "app_extension", WIDGET_TARGET, bundleId);
  // The sources join the group and this phase below, as on an existing project.
  const group = addPbxGroupWithOwnFiles(
    project,
    ["Assets.xcassets", "Info.plist"],
    WIDGET_TARGET,
    WIDGET_TARGET,
  );
  project.addToPbxGroup(group.uuid, project.getFirstProject().firstProject.mainGroup);
  project.addBuildPhase([], "PBXSourcesBuildPhase", "Sources", target.uuid);
  project.addBuildPhase(["Assets.xcassets"], "PBXResourcesBuildPhase", "Resources", target.uuid);
  project.addBuildPhase([], "PBXFrameworksBuildPhase", "Frameworks", target.uuid);
}

/** Every run, so the extension's version keeps matching the app's. */
function setWidgetBuildSettings(config, project) {
  for (const entry of Object.values(project.pbxXCBuildConfigurationSection())) {
    // Quoted when the target was just added, bare when read back from an existing project.
    if (entry.buildSettings?.PRODUCT_NAME?.replaceAll('"', "") !== WIDGET_TARGET) continue;
    Object.assign(entry.buildSettings, {
      APPLICATION_EXTENSION_API_ONLY: "YES",
      CODE_SIGN_ENTITLEMENTS: `${WIDGET_TARGET}/${WIDGET_TARGET}.entitlements`,
      CODE_SIGN_STYLE: "Automatic",
      CURRENT_PROJECT_VERSION: config.ios?.buildNumber ?? "1",
      GENERATE_INFOPLIST_FILE: "NO",
      INFOPLIST_FILE: `${WIDGET_TARGET}/Info.plist`,
      // Record Message needs iOS 18, as does the bots-at-work card, and the widget only draws activities.
      IPHONEOS_DEPLOYMENT_TARGET: "18.0",
      MARKETING_VERSION: config.version ?? "1.0",
      // ios-widgets/Info.plist hands it to the extension as RakazoAppGroup.
      RAKAZO_APP_GROUP: appGroup(config),
      SWIFT_VERSION: "5.0",
      TARGETED_DEVICE_FAMILY: '"1,2"',
    });
  }
}

/** The App Group the app saves the widgets' bots in, as the share extension and watch use. */
function widgetEntitlements(group) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.application-groups</key>
  <array>
    <string>${group}</string>
  </array>
</dict>
</plist>
`;
}

module.exports = withAppIntents;
