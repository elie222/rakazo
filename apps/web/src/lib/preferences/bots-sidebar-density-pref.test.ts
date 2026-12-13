import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeBotsSidebarDensity } from "./bots-sidebar-density-pref";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function loadPreference() {
  return (await import("./bots-sidebar-density-pref")).botsSidebarDensityPreference;
}

describe("bot sidebar density preference", () => {
  it("defaults to Comfortable and accepts only Compact as the compact value", async () => {
    expect(normalizeBotsSidebarDensity(null)).toBe("comfortable");
    expect(normalizeBotsSidebarDensity("unknown")).toBe("comfortable");
    expect(normalizeBotsSidebarDensity(" COMPACT ")).toBe("compact");
    expect(normalizeBotsSidebarDensity("comfortable")).toBe("comfortable");
    vi.stubGlobal("localStorage", undefined);
    expect((await loadPreference()).get()).toBe("comfortable");
  });

  it.each([
    ["compact", "compact"],
    ["unexpected", "comfortable"],
  ] as const)("reads saved %s as %s", async (saved, expected) => {
    vi.stubGlobal("localStorage", { getItem: () => saved, setItem: () => undefined });
    expect((await loadPreference()).get()).toBe(expected);
  });
});
