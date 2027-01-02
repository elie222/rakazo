import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ConfigContext, ExpoConfig } from "expo/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import appConfig from "../../../app.config";

beforeEach(() => {
  vi.stubEnv("EAS_BUILD_PROFILE", "production");
  vi.stubEnv("CONFIGURATION", undefined);
  vi.stubEnv("PLATFORM_NAME", undefined);
  vi.stubEnv("EXPO_PUBLIC_API_URL", "https://app.example.com");
  vi.stubEnv("RAKAZO_IOS_BUNDLE_ID", undefined);
  vi.stubEnv("RAKAZO_APPLE_TEAM_ID", undefined);
  vi.stubEnv("RAKAZO_EXPO_PROJECT_ID", undefined);
  vi.stubEnv("RAKAZO_EXPO_OWNER", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const config: ExpoConfig = {
  name: "Example",
  slug: "example",
  android: { package: "com.example.app", permissions: ["POST_NOTIFICATIONS"] },
  ios: { bundleIdentifier: "com.example.app" },
  extra: { example: true },
};

function context(config: ExpoConfig, projectRoot = "/project"): ConfigContext {
  return { config, projectRoot, staticConfigPath: null, packageJsonPath: null };
}

const passkeys = {
  ios: { ...config.ios, associatedDomains: ["webcredentials:app.example.com"] },
  extra: { ...config.extra, passkeyRpIds: ["app.example.com"] },
};

describe("mobile app config", () => {
  it("loads the Firebase file path while preserving the existing config", () => {
    vi.stubEnv("GOOGLE_SERVICES_JSON", "/build/google-services.json");

    expect(appConfig(context(config))).toEqual({
      ...config,
      ...passkeys,
      android: { ...config.android, googleServicesFile: "/build/google-services.json" },
    });
    expect(config.android).not.toHaveProperty("googleServicesFile");
  });

  it("leaves the config unchanged when no variable applies", () => {
    vi.stubEnv("EAS_BUILD_PROFILE", "development");
    vi.stubEnv("EXPO_PUBLIC_API_URL", undefined);
    vi.stubEnv("GOOGLE_SERVICES_JSON", undefined);
    const existing = {
      ...config,
      android: { ...config.android, googleServicesFile: "./custom-google-services.json" },
    };

    expect(appConfig(context(existing))).toBe(existing);
    expect(appConfig(context(config))).toBe(config);
  });

  it("adds Android config when none exists", () => {
    vi.stubEnv("GOOGLE_SERVICES_JSON", "/build/google-services.json");
    const { android: _android, ...withoutAndroid } = config;

    expect(appConfig(context(withoutAndroid))).toEqual({
      ...withoutAndroid,
      ...passkeys,
      android: { googleServicesFile: "/build/google-services.json" },
    });
  });

  it("associates the default server's domain for passkeys and keeps other domains", () => {
    vi.stubEnv("EXPO_PUBLIC_API_URL", "https://App.Example.com:8443/api");
    const existing = { ...config, ios: { ...config.ios, associatedDomains: ["applinks:x.test"] } };

    expect(appConfig(context(existing))).toEqual({
      ...config,
      ios: {
        ...config.ios,
        associatedDomains: ["applinks:x.test", "webcredentials:app.example.com"],
      },
      extra: { ...config.extra, passkeyRpIds: ["app.example.com"] },
    });
  });

  it("asks a development build to fetch the association itself in developer mode", () => {
    vi.stubEnv("EAS_BUILD_PROFILE", "development");
    vi.stubEnv("RAKAZO_PASSKEY_DEVELOPER_MODE", "1");

    expect(appConfig(context(config))).toEqual({
      ...config,
      ios: { ...config.ios, associatedDomains: ["webcredentials:app.example.com?mode=developer"] },
      extra: { ...config.extra, passkeyRpIds: ["app.example.com"] },
    });
  });

  it.each([
    "http://app.example.com",
    "https://localhost:3100",
    "https://192.168.1.20",
    "https://[::1]",
    "not a url",
  ])("skips passkey domains for %s", (url) => {
    vi.stubEnv("EAS_BUILD_PROFILE", "development");
    vi.stubEnv("EXPO_PUBLIC_API_URL", url);
    vi.stubEnv("GOOGLE_SERVICES_JSON", undefined);

    expect(appConfig(context(config))).toBe(config);
  });

  it("moves iOS bundle ID, team ID, share app group, and EAS extensions, and detaches upstream Expo defaults when no project ID is given", () => {
    vi.stubEnv("RAKAZO_IOS_BUNDLE_ID", "com.example.rakazo");
    vi.stubEnv("RAKAZO_APPLE_TEAM_ID", "TEAM123456");
    const upstream: ExpoConfig = {
      ...config,
      owner: "upstream",
      ios: { bundleIdentifier: "com.rakazo.app", supportsTablet: true },
      plugins: [
        "expo-router",
        [
          "expo-sharing",
          {
            ios: { enabled: true, appGroupId: "group.com.rakazo.app" },
            android: { enabled: true },
          },
        ],
      ],
      extra: {
        ...config.extra,
        eas: {
          projectId: "upstream-project",
          build: {
            experimental: {
              ios: {
                appExtensions: [
                  {
                    targetName: "RakazoWidgets",
                    bundleIdentifier: "com.rakazo.app.widgets",
                  },
                  {
                    targetName: "expo-sharing-extension",
                    bundleIdentifier: "com.rakazo.app.expo-sharing-extension",
                    entitlements: {
                      "com.apple.security.application-groups": ["group.com.rakazo.app"],
                    },
                  },
                  {
                    targetName: "OtherExt",
                    bundleIdentifier: "org.other.ext",
                    entitlements: {
                      "com.apple.security.application-groups": ["group.org.other"],
                    },
                  },
                ],
              },
            },
          },
        },
      },
      updates: { url: "https://u.expo.dev/upstream-project", fallbackToCacheTimeout: 0 },
    };

    const actual = appConfig(context(upstream));
    expect(actual).toEqual({
      name: upstream.name,
      slug: upstream.slug,
      android: upstream.android,
      ios: {
        bundleIdentifier: "com.example.rakazo",
        supportsTablet: true,
        appleTeamId: "TEAM123456",
        associatedDomains: ["webcredentials:app.example.com"],
      },
      plugins: [
        "expo-router",
        [
          "expo-sharing",
          {
            ios: { enabled: true, appGroupId: "group.com.example.rakazo" },
            android: { enabled: true },
          },
        ],
      ],
      extra: {
        ...passkeys.extra,
        iosAppGroup: "group.com.example.rakazo",
        eas: {
          build: {
            experimental: {
              ios: {
                appExtensions: [
                  {
                    targetName: "RakazoWidgets",
                    bundleIdentifier: "com.example.rakazo.widgets",
                  },
                  {
                    targetName: "expo-sharing-extension",
                    bundleIdentifier: "com.example.rakazo.expo-sharing-extension",
                    entitlements: {
                      "com.apple.security.application-groups": ["group.com.example.rakazo"],
                    },
                  },
                  {
                    targetName: "OtherExt",
                    bundleIdentifier: "org.other.ext",
                    entitlements: {
                      "com.apple.security.application-groups": ["group.org.other"],
                    },
                  },
                ],
              },
            },
          },
        },
      },
      updates: { enabled: false, fallbackToCacheTimeout: 0 },
    });
    expect(actual).not.toHaveProperty("owner");
    expect(upstream.ios?.bundleIdentifier).toBe("com.rakazo.app");
  });

  it("points push tokens and OTA updates at a self-built app's own Expo project", () => {
    vi.stubEnv("RAKAZO_EXPO_PROJECT_ID", "own-project");
    vi.stubEnv("RAKAZO_EXPO_OWNER", "own-owner");
    const upstream: ExpoConfig = {
      ...config,
      owner: "upstream",
      extra: { ...config.extra, eas: { projectId: "upstream-project", build: { keep: true } } },
      updates: { url: "https://u.expo.dev/upstream-project", fallbackToCacheTimeout: 0 },
    };

    expect(appConfig(context(upstream))).toEqual({
      ...upstream,
      ...passkeys,
      owner: "own-owner",
      extra: {
        ...passkeys.extra,
        eas: { projectId: "own-project", build: { keep: true } },
      },
      updates: { url: "https://u.expo.dev/own-project", fallbackToCacheTimeout: 0 },
    });
  });

  it("requires signed updates only when the certificate is committed and updates are on", () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), "app-config-"));
    try {
      mkdirSync(path.join(projectRoot, "certs"));
      writeFileSync(path.join(projectRoot, "certs/certificate.pem"), "certificate");
      const upstream: ExpoConfig = {
        ...config,
        extra: { ...config.extra, eas: { projectId: "upstream-project" } },
        updates: { url: "https://u.expo.dev/upstream-project" },
      };

      expect(appConfig(context(upstream, projectRoot)).updates).toEqual({
        url: "https://u.expo.dev/upstream-project",
        codeSigningCertificate: "./certs/certificate.pem",
        codeSigningMetadata: { keyid: "main", alg: "rsa-v1_5-sha256" },
      });
      expect(appConfig(context(config, projectRoot)).updates).toBeUndefined();

      vi.stubEnv("RAKAZO_EXPO_PROJECT_ID", "own-project");
      expect(appConfig(context(upstream, projectRoot)).updates).toEqual({
        url: "https://u.expo.dev/own-project",
      });
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("drops upstream owner when RAKAZO_EXPO_PROJECT_ID is set without RAKAZO_EXPO_OWNER", () => {
    vi.stubEnv("RAKAZO_EXPO_PROJECT_ID", "own-project");
    const upstream: ExpoConfig = {
      ...config,
      owner: "upstream",
      extra: { ...config.extra, eas: { projectId: "upstream-project" } },
      updates: { url: "https://u.expo.dev/upstream-project" },
    };

    const actual = appConfig(context(upstream));
    expect(actual).toEqual({
      name: upstream.name,
      slug: upstream.slug,
      android: upstream.android,
      ...passkeys,
      extra: {
        ...passkeys.extra,
        eas: { projectId: "own-project" },
      },
      updates: { url: "https://u.expo.dev/own-project" },
    });
    expect(actual).not.toHaveProperty("owner");
  });

  it("combines self-signed iOS bundle and Expo project overrides without clobbering EAS config", () => {
    vi.stubEnv("RAKAZO_IOS_BUNDLE_ID", "com.example.rakazo");
    vi.stubEnv("RAKAZO_EXPO_PROJECT_ID", "own-project");
    const upstream: ExpoConfig = {
      ...config,
      owner: "upstream",
      ios: { bundleIdentifier: "com.rakazo.app" },
      extra: {
        ...config.extra,
        eas: {
          projectId: "upstream-project",
          build: {
            experimental: {
              ios: {
                appExtensions: [
                  {
                    targetName: "AgentNotifications",
                    bundleIdentifier: "com.rakazo.app.notifications",
                  },
                ],
              },
            },
          },
        },
      },
      updates: { url: "https://u.expo.dev/upstream-project" },
    };

    const actual = appConfig(context(upstream));
    expect(actual).toEqual({
      name: upstream.name,
      slug: upstream.slug,
      android: upstream.android,
      ios: {
        bundleIdentifier: "com.example.rakazo",
        associatedDomains: ["webcredentials:app.example.com"],
      },
      extra: {
        ...passkeys.extra,
        iosAppGroup: "group.com.example.rakazo",
        eas: {
          projectId: "own-project",
          build: {
            experimental: {
              ios: {
                appExtensions: [
                  {
                    targetName: "AgentNotifications",
                    bundleIdentifier: "com.example.rakazo.notifications",
                  },
                ],
              },
            },
          },
        },
      },
      updates: { url: "https://u.expo.dev/own-project" },
    });
    expect(actual).not.toHaveProperty("owner");
  });

  it("rejects malformed bundle IDs, team IDs, and Expo project IDs", () => {
    vi.stubEnv("RAKAZO_IOS_BUNDLE_ID", "not a bundle id");
    expect(() => appConfig(context(config))).toThrow(
      "RAKAZO_IOS_BUNDLE_ID must be a reverse-DNS bundle identifier.",
    );

    vi.stubEnv("RAKAZO_IOS_BUNDLE_ID", undefined);
    vi.stubEnv("RAKAZO_APPLE_TEAM_ID", "Team (ABC123)");
    expect(() => appConfig(context(config))).toThrow(
      "RAKAZO_APPLE_TEAM_ID must be a 10-character Apple Developer Team ID.",
    );

    vi.stubEnv("RAKAZO_APPLE_TEAM_ID", undefined);
    vi.stubEnv("RAKAZO_EXPO_PROJECT_ID", "https://u.expo.dev/abc");
    expect(() => appConfig(context(config))).toThrow(
      "RAKAZO_EXPO_PROJECT_ID must be an Expo project ID.",
    );
  });

  describe("physical-device API URL guard", () => {
    it.each([
      {
        label: "EAS production environment",
        env: { EAS_BUILD_PROFILE: "production" },
      },
      {
        label: "EAS preview environment",
        env: { EAS_BUILD_PROFILE: "preview" },
      },
      {
        label: "EAS android-apk environment",
        env: { EAS_BUILD_PROFILE: "android-apk" },
      },
      {
        label: "EAS diagnostic environment",
        env: { EAS_BUILD_PROFILE: "diagnostic" },
      },
      {
        label: "Xcode iOS device Release build",
        env: { EAS_BUILD_PROFILE: undefined, CONFIGURATION: "Release", PLATFORM_NAME: "iphoneos" },
      },
    ])("requires a reachable https:// API URL for $label", ({ label, env }) => {
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);

      vi.stubEnv("EXPO_PUBLIC_API_URL", undefined);
      expect(() => appConfig(context(config))).toThrow(label);

      vi.stubEnv("EXPO_PUBLIC_API_URL", "http://127.0.0.1:3100");
      expect(() => appConfig(context(config))).toThrow("must use HTTPS");

      vi.stubEnv("EXPO_PUBLIC_API_URL", "https:app.example.com");
      expect(() => appConfig(context(config))).toThrow("must be a valid https:// URL.");

      vi.stubEnv("EXPO_PUBLIC_API_URL", "https://localhost:3100");
      expect(() => appConfig(context(config))).toThrow("localhost or a loopback address");

      vi.stubEnv("EXPO_PUBLIC_API_URL", "https://app.example.com");
      expect(() => appConfig(context(config))).not.toThrow();
    });

    it.each([
      "https://localhost",
      "https://localhost:3100",
      "https://localhost.",
      "https://api.localhost:3100",
      "https://127.0.0.1:3100",
      "https://127.0.0.2",
      "https://[::1]:3100",
      "https://[::ffff:127.0.0.1]",
      "https://0.0.0.0:3100",
      "https://[::]:3100",
      "https://[::ffff:0.0.0.0]",
    ])("rejects loopback API URL %s for device builds", (url) => {
      vi.stubEnv("EXPO_PUBLIC_API_URL", url);
      expect(() => appConfig(context(config))).toThrow("localhost or a loopback address");
    });

    it.each([
      "https:app.example.com",
      "https:/app.example.com",
      "https:///app.example.com",
      "https:\\\\app.example.com",
      " https://app.example.com ",
    ])("rejects non-explicit HTTPS URL spelling %s", (url) => {
      vi.stubEnv("EXPO_PUBLIC_API_URL", url);
      expect(() => appConfig(context(config))).toThrow("must be a valid https:// URL.");
    });

    it("allows Release iOS Simulator and Debug builds without a remote HTTPS API URL", () => {
      vi.stubEnv("EAS_BUILD_PROFILE", undefined);
      vi.stubEnv("GOOGLE_SERVICES_JSON", undefined);

      // Unsigned iOS Simulator CI builds Release with no API URL.
      vi.stubEnv("CONFIGURATION", "Release");
      vi.stubEnv("PLATFORM_NAME", "iphonesimulator");
      vi.stubEnv("EXPO_PUBLIC_API_URL", undefined);
      expect(appConfig(context(config))).toBe(config);

      // Local Release simulator benchmarks target a loopback HTTP API.
      vi.stubEnv("EXPO_PUBLIC_API_URL", "http://127.0.0.1:3120");
      expect(appConfig(context(config))).toBe(config);

      // Debug builds on physical devices remain open for local development.
      vi.stubEnv("CONFIGURATION", "Debug");
      vi.stubEnv("PLATFORM_NAME", "iphoneos");
      vi.stubEnv("EXPO_PUBLIC_API_URL", undefined);
      expect(appConfig(context(config))).toBe(config);
    });

    it("strips iOS extensions for local dev when RAKAZO_IOS_MINIMAL=1 and rejects it on release builds", () => {
      vi.stubEnv("RAKAZO_IOS_MINIMAL", "1");
      vi.stubEnv("EAS_BUILD_PROFILE", undefined);
      vi.stubEnv("EXPO_PUBLIC_API_URL", undefined);
      const full: ExpoConfig = {
        ...config,
        plugins: [
          "expo-router",
          "./plugins/with-share-extension",
          ["expo-sharing", { ios: { enabled: true }, android: { enabled: true } }],
          "./plugins/with-agent-notifications",
          "./plugins/with-app-intents",
          "./plugins/with-apple-watch",
        ],
        extra: {
          ...config.extra,
          eas: {
            projectId: "p",
            build: {
              experimental: {
                ios: {
                  appExtensions: [
                    { targetName: "RakazoWatch", bundleIdentifier: "com.rakazo.app.watchkitapp" },
                  ],
                },
              },
            },
          },
        },
      };

      const minimal = appConfig(context(full));
      expect(minimal.plugins).toEqual([
        "expo-router",
        ["expo-sharing", { ios: { enabled: false }, android: { enabled: true } }],
      ]);
      expect(minimal.extra?.eas?.build?.experimental?.ios).toEqual({});

      vi.stubEnv("EAS_BUILD_PROFILE", "production");
      vi.stubEnv("EXPO_PUBLIC_API_URL", "https://app.example.com");
      expect(() => appConfig(context(full))).toThrow("RAKAZO_IOS_MINIMAL=1 cannot be used");
    });
  });
});
