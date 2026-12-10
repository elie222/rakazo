import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const mobile = join(import.meta.dirname, "..");
const read = (file) => readFileSync(join(mobile, file), "utf8");
const WIDGETS = join(mobile, "ios-widgets");
const require = createRequire(import.meta.url);
const plist = createRequire(
  require.resolve("@expo/config-plugins", {
    paths: [dirname(require.resolve("expo/config-plugins"))],
  }),
)("@expo/plist").default;
const constant = (file, name) => read(file).match(new RegExp(`${name} = "([^"]+)"`))?.[1];

describe("RakazoIntents", () => {
  // The intents read what the app saved; renaming a key on one side would break them silently.
  it("reads the secure-store keys the app writes", () => {
    const swift = read("ios-intents/RakazoIntents.swift");
    for (const [file, name] of [
      ["lib/api/session.ts", "SESSION_KEY"],
      ["lib/api/server-config.ts", "API_BASE_STORAGE_KEY"],
      ["lib/api/api.ts", "SPACE_KEY"],
      ["lib/inbox/last-bot.ts", "LAST_BOT_KEY"],
      ["lib/api/server-headers.ts", "SERVER_HEADERS_KEY"],
    ]) {
      const key = constant(file, name);
      expect(key, `${name} in ${file}`).toBeTruthy();
      expect(swift).toContain(`secureStoreItem("${key}")`);
    }
  });

  it("falls back to the app's own default server", () => {
    const local = constant("lib/api/server-config.ts", "LOCAL_API");
    expect(read("plugins/with-app-intents.js")).toContain(`"${local}"`);
  });
});

describe("withAppIntents prebuild", () => {
  it("refreshes the sources without duplicating their build references", () => {
    const files = new Set();
    const copied = [];
    const written = [];
    const added = [];
    const widgetSettings = { PRODUCT_NAME: '"RakazoWidgets"' };
    const config = {
      version: "2.0.0",
      ios: { bundleIdentifier: "com.example.app", buildNumber: "7" },
      modRequest: { projectRoot: "/project", platformProjectRoot: "/project/ios" },
      modResults: {
        hasFile: (file) => files.has(file),
        pbxTargetByName: (name) => (name === "RakazoWidgets" ? {} : undefined),
        pbxNativeTargetSection: () => ({
          "app-target": { name: "Rakazo" },
          "app-target_comment": "Rakazo",
          "widget-target": { name: '"RakazoWidgets"' },
        }),
        pbxXCBuildConfigurationSection: () => ({ widget: { buildSettings: widgetSettings } }),
      },
    };
    const appPlist = { modResults: { UIBackgroundModes: ["audio"] } };
    const module = { exports: {} };
    runInNewContext(read("plugins/with-app-intents.js"), {
      module,
      __dirname: join(mobile, "plugins"),
      process: { env: { EXPO_PUBLIC_API_URL: "https://api.example.test" } },
      require: (name) => {
        if (name === "node:fs")
          return {
            copyFileSync: (...args) => copied.push(args),
            cpSync: (...args) => copied.push(args.slice(0, 2)),
            writeFileSync: (...args) => written.push(args),
          };
        if (name === "node:path") return { join };
        if (name === "./pbx-group") return require("./pbx-group.js");
        if (name === "./app-group") return require("./app-group.js");
        if (name === "expo/config-plugins")
          return {
            withInfoPlist: (value, mod) => {
              mod({ ...appPlist, ios: value.ios });
              return value;
            },
            withXcodeProject: (value, mod) => mod(value),
            IOSConfig: {
              XcodeUtils: {
                getProjectName: () => "Rakazo",
                addBuildSourceFileToGroup: (input) => {
                  // Like the real helper, a file already in its group is skipped.
                  const key = `${input.groupName}/${input.filepath}`;
                  if (!files.has(key)) added.push(input);
                  files.add(key);
                  files.add(input.filepath);
                },
              },
            },
          };
        throw new Error(`Unexpected module: ${name}`);
      },
    });
    module.exports(config);
    module.exports(config);
    expect(appPlist.modResults.RakazoDefaultApiBase).toBe("https://api.example.test");
    expect(appPlist.modResults.UIBackgroundModes).toEqual(["audio"]);
    expect(copied).toContainEqual([
      join(mobile, "ios-intents/RakazoIntents.swift"),
      "/project/ios/Rakazo/RakazoIntents.swift",
    ]);
    expect(added.map((input) => input.filepath)).toEqual([
      "Rakazo/RakazoIntents.swift",
      "Rakazo/VoiceMessageRecorder.swift",
      "Rakazo/VoiceMessageActivity.swift",
      "Rakazo/RakazoControlIntents.swift",
      "Rakazo/BotsSnapshot.swift",
      "Rakazo/VoiceChatControlConstants.swift",
      "RakazoWidgets.swift",
      "WorkLiveActivity.swift",
      "VoiceMessageActivity.swift",
      "WorkActivityAttributes.swift",
      "VoiceChatControlConstants.swift",
      "BotsSnapshot.swift",
      "BotAvatar.swift",
      "BotsWidget.swift",
      "RakazoControls.swift",
      "RakazoControlIntents.swift",
    ]);
    // An existing widget target still gets every source, in its own group and build phase.
    expect(added.slice(6).every((input) => input.targetUuid === "widget-target")).toBe(true);
    expect(added.slice(6).every((input) => input.groupName === "RakazoWidgets")).toBe(true);
    // The widget sources exist on disk to be copied, and the control's button reaches both targets.
    for (const input of added.slice(6)) {
      const file = input.filepath;
      const source = [
        WIDGETS,
        join(mobile, "ios-intents"),
        join(mobile, "modules/rakazo-notifications/ios"),
        join(mobile, "modules/rakazo-voice-chat/ios"),
      ];
      expect(
        source.some((dir) => existsSync(join(dir, file))),
        file,
      ).toBe(true);
    }
    expect(copied).toContainEqual([
      join(mobile, "ios-intents/RakazoControlIntents.swift"),
      "/project/ios/RakazoWidgets/RakazoControlIntents.swift",
    ]);
    expect(copied).toContainEqual([
      join(mobile, "ios-intents/BotsSnapshot.swift"),
      "/project/ios/RakazoWidgets/BotsSnapshot.swift",
    ]);
    expect(copied).toContainEqual([
      join(mobile, "modules/rakazo-voice-chat/ios/VoiceChatControlConstants.swift"),
      "/project/ios/Rakazo/VoiceChatControlConstants.swift",
    ]);
    expect(copied).toContainEqual([
      join(mobile, "modules/rakazo-voice-chat/ios/VoiceChatControlConstants.swift"),
      "/project/ios/RakazoWidgets/VoiceChatControlConstants.swift",
    ]);
    // The app and the widget are signed into one App Group, and each reads its name from its
    // Info.plist: the app's directly, the widget's through its build setting.
    const group = "group.com.example.app";
    expect(written).toHaveLength(2);
    expect(written[0][0]).toBe("/project/ios/RakazoWidgets/RakazoWidgets.entitlements");
    expect(plist.parse(written[0][1])).toEqual({
      "com.apple.security.application-groups": [group],
    });
    expect(appPlist.modResults.RakazoAppGroup).toBe(group);
    expect(copied).toContainEqual([WIDGETS, "/project/ios/RakazoWidgets"]);
    const widgetPlist = plist.parse(readFileSync(join(WIDGETS, "Info.plist"), "utf8"));
    expect(widgetPlist.RakazoAppGroup).toBe("$(RAKAZO_APP_GROUP)");
    expect(widgetSettings).toMatchObject({
      RAKAZO_APP_GROUP: group,
      CODE_SIGN_ENTITLEMENTS: "RakazoWidgets/RakazoWidgets.entitlements",
      CURRENT_PROJECT_VERSION: "7",
      MARKETING_VERSION: "2.0.0",
    });
  });
});

describe("voice message Live Activity", () => {
  // EAS signs only the extensions app.json lists, under the bundle id the plugin gives them.
  it("lists the widget extension for EAS signing", () => {
    const app = JSON.parse(read("app.json")).expo;
    const extension = app.extra.eas.build.experimental.ios.appExtensions.find(
      ({ targetName }) => targetName === "RakazoWidgets",
    );
    expect(read("plugins/with-app-intents.js")).toContain(`"${extension.targetName}"`);
    expect(extension.bundleIdentifier).toBe(`${app.ios.bundleIdentifier}.widgets`);
  });

  it("signs the widget extension into the share extension's App Group", () => {
    const extensions = JSON.parse(read("app.json")).expo.extra.eas.build.experimental.ios
      .appExtensions;
    const groups = (name) =>
      extensions.find(({ targetName }) => targetName === name).entitlements[
        "com.apple.security.application-groups"
      ];
    expect(groups("RakazoWidgets")).toEqual(groups("expo-sharing-extension"));
    // EAS reads the group from app.json; the plugins name it for the targets.
    const app = JSON.parse(read("app.json")).expo;
    expect(groups("RakazoWidgets")).toEqual([require("./app-group.js").appGroup(app)]);
  });
});
