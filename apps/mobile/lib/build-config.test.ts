import type { ConfigContext, ExpoConfig } from "expo/config";
import { afterEach, describe, expect, it, vi } from "vitest";
import configureApp from "../app.config";

const config: ExpoConfig = { name: "Ateam", slug: "test-app" };
const context = { config } as ConfigContext;

afterEach(() => vi.unstubAllEnvs());

describe.each([
  { label: "Xcode Release archive", env: { CONFIGURATION: "Release" } },
  { label: "EAS preview environment", env: { EAS_BUILD_PROFILE: "preview" } },
  { label: "EAS production environment", env: { EAS_BUILD_PROFILE: "production" } },
  { label: "EAS android-apk environment", env: { EAS_BUILD_PROFILE: "android-apk" } },
  { label: "EAS diagnostic environment", env: { EAS_BUILD_PROFILE: "diagnostic" } },
])("$label", ({ label, env }) => {
  it("requires a real HTTPS server instead of the localhost fallback", () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    vi.stubEnv("EXPO_PUBLIC_API_URL", undefined);
    expect(() => configureApp(context)).toThrow(label);
    vi.stubEnv("EXPO_PUBLIC_API_URL", "http://127.0.0.1:3100");
    expect(() => configureApp(context)).toThrow("must use HTTPS");
    vi.stubEnv("EXPO_PUBLIC_API_URL", "https://app.example.com");
    expect(() => configureApp(context)).not.toThrow();
  });
});

it("keeps local development available without a server URL", () => {
  vi.stubEnv("EAS_BUILD_PROFILE", undefined);
  vi.stubEnv("CONFIGURATION", "Debug");
  vi.stubEnv("EXPO_PUBLIC_API_URL", undefined);
  expect(configureApp(context)).toBe(config);
});
