import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeAppRailLabels } from "./app-rail-labels-pref";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function loadPreference() {
  return (await import("./app-rail-labels-pref")).appRailLabelsPreference;
}

describe("app rail labels preference", () => {
  it("defaults to Icons and accepts only Vertical as the labelled value", async () => {
    expect(normalizeAppRailLabels(null)).toBe("icons");
    expect(normalizeAppRailLabels("unknown")).toBe("icons");
    expect(normalizeAppRailLabels(" VERTICAL ")).toBe("vertical");
    expect(normalizeAppRailLabels("icons")).toBe("icons");
    vi.stubGlobal("localStorage", undefined);
    expect((await loadPreference()).get()).toBe("icons");
  });

  it.each([
    ["vertical", "vertical"],
    ["unexpected", "icons"],
  ] as const)("reads saved %s as %s", async (saved, expected) => {
    vi.stubGlobal("localStorage", { getItem: () => saved, setItem: () => undefined });
    expect((await loadPreference()).get()).toBe(expected);
  });
});
