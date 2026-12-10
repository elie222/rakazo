import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const mobile = join(import.meta.dirname, "..");
const read = (file) => readFileSync(join(mobile, file), "utf8");
const WIDGETS = join(mobile, "ios-widgets");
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

  it("hands a voice chat to the module that reads it", () => {
    const swift = read("ios-intents/RakazoIntents.swift");
    const module = read("modules/rakazo-voice-chat/ios/RakazoVoiceChatModule.swift");
    expect(swift).toContain('"rakazo.pending_voice_chat"');
    expect(module).toContain('"rakazo.pending_voice_chat"');
    for (const source of [swift, module]) {
      expect(source).toContain('Notification.Name("RakazoPendingVoiceChat")');
    }
  });

  it("reads the widget snapshot the app writes", () => {
    const key = constant("lib/widgets/widget-snapshot.ts", "WIDGET_SNAPSHOT_KEY");
    expect(key).toBeTruthy();
    expect(read("ios-intents/BotsSnapshot.swift")).toContain(`key = "${key}"`);
    expect(read("modules/rakazo-notifications/ios/RakazoWidgetSnapshot.swift")).toContain(
      `key = "${key}"`,
    );
  });

  it("reads the fields the snapshot builder writes", () => {
    const swift = read("ios-intents/BotsSnapshot.swift");
    const ts = read("lib/widgets/widget-snapshot.ts");
    const fields = ["apiBase", "userId", "updatedAt", "previews", "waiting", "paths", "bots"];
    const botFields = ["spaceId", "name", "state", "unread", "activity", "preview", "avatar"];
    for (const field of [...fields, ...botFields]) {
      expect(ts, field).toMatch(new RegExp(`\\b${field}\\??:`));
      expect(swift, field).toMatch(new RegExp(`var ${field}\\b`));
    }
    const avatar = read("lib/widgets/widget-avatar.ts");
    for (const field of ["kind", "color", "fill", "body", "eyes", "eyeInk", "file"]) {
      expect(avatar, field).toMatch(new RegExp(`\\b${field}\\??:`));
      expect(swift, field).toMatch(new RegExp(`var ${field}\\b`));
    }
    for (const value of [
      "waiting",
      "working",
      "idle",
      "never",
      "unlocked",
      "always",
      "art",
      "image",
      "plain",
    ]) {
      expect(swift).toMatch(new RegExp(`\\b${value}\\b`));
      expect(`${ts}${avatar}`).toContain(`"${value}"`);
    }
  });

  it("marks a bot from a push with the snapshot's own fields", () => {
    const swift = read("modules/rakazo-notifications/ios/RakazoWidgetSnapshot.swift");
    // The kinds the server pushes for a bot that needs the user and one that finished.
    const kinds = read("../../packages/contracts/src/threads/thread.ts").match(
      /kind: z\.enum\(\[([^\]]+)\]\)/,
    )?.[1];
    for (const kind of ["help", "takeover", "completion", "failure"]) {
      expect(kinds).toContain(`"${kind}"`);
      expect(swift).toContain(`kind == "${kind}"`);
    }
    for (const field of ["state", "activity", "unread", "updatedAt", "waiting", "labels"]) {
      expect(swift).toContain(`["${field}"]`);
    }
    expect(read("modules/rakazo-notifications/expo-module.config.json")).toContain(
      "RakazoWidgetsSubscriber",
    );
  });

  it("starts and ends the control's voice chat through the app's own paths", () => {
    const swift = read("ios-intents/RakazoIntents.swift");
    const control = read("ios-intents/RakazoControlIntents.swift");
    const module = read("modules/rakazo-voice-chat/ios/RakazoVoiceChatModule.swift");
    expect(swift).toContain("func startControlVoiceChat(_ bot: WidgetBotEntity?)");
    expect(swift).toContain("try await startVoiceChat(");
    expect(swift).toContain('Notification.Name("RakazoEndVoiceChat")');
    expect(module).toContain('Notification.Name("RakazoEndVoiceChat")');
    expect(control).toContain("endControlVoiceChat()");
    // The flag the module writes is the one the control reads, and the control it reloads.
    expect(module).toContain('activeKey = "rakazo.voice_chat_active"');
    expect(control).toContain('key = "rakazo.voice_chat_active"');
    expect(module).toContain('controlKind = "com.rakazo.control.talk-to-bot"');
    expect(read("ios-widgets/RakazoControls.swift")).toContain(
      'kind = "com.rakazo.control.talk-to-bot"',
    );
    // The widget extension cannot reach the app's UIKit code.
    expect(control).not.toContain("import UIKit");
    expect(read("ios-widgets/RakazoControls.swift")).not.toContain("import UIKit");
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
    const plist = { modResults: { UIBackgroundModes: ["audio"] } };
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
        if (name === "./pbx-group") return createRequire(import.meta.url)("./pbx-group.js");
        if (name === "expo/config-plugins")
          return {
            withInfoPlist: (value, mod) => {
              mod(plist);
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
    expect(plist.modResults.RakazoDefaultApiBase).toBe("https://api.example.test");
    expect(plist.modResults.UIBackgroundModes).toEqual(["audio"]);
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
      "RakazoWidgets.swift",
      "WorkLiveActivity.swift",
      "VoiceMessageActivity.swift",
      "WorkActivityAttributes.swift",
      "BotsSnapshot.swift",
      "BotAvatar.swift",
      "BotsWidget.swift",
      "RakazoControls.swift",
      "RakazoControlIntents.swift",
    ]);
    // An existing widget target still gets every source, in its own group and build phase.
    expect(added.slice(5).every((input) => input.targetUuid === "widget-target")).toBe(true);
    expect(added.slice(5).every((input) => input.groupName === "RakazoWidgets")).toBe(true);
    // The widget sources exist on disk to be copied, and the control's button reaches both targets.
    for (const input of added.slice(5)) {
      const file = input.filepath;
      const source = [
        WIDGETS,
        join(mobile, "ios-intents"),
        join(mobile, "modules/rakazo-notifications/ios"),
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
    // The widget reads the bots the app saves in the App Group the share extension also uses.
    expect(written).toHaveLength(2);
    expect(written[0][0]).toBe("/project/ios/RakazoWidgets/RakazoWidgets.entitlements");
    expect(written[0][1]).toContain("<string>group.com.example.app</string>");
    expect(widgetSettings).toMatchObject({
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
  });
});
