import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readUiAppearance, writeUiAppearance } from "../setup/setup-store.js";
import { appWindowBackground } from "../windows/window-options.js";
import type { DesktopAppearancePreference, DesktopThemeTarget } from "./appearance.js";
import {
  appWindowUsesDarkColors,
  createAppearanceHandler,
  setSetupAppearance,
  startDesktopAppearance,
  systemUsesDarkColors,
} from "./appearance.js";

function createFakeTheme(initialOsDark = false): DesktopThemeTarget & {
  setOsDark: (dark: boolean) => void;
} {
  const emitter = new EventEmitter();
  let source: DesktopAppearancePreference = "system";
  let osDark = initialOsDark;
  return {
    get themeSource() {
      return source;
    },
    set themeSource(next: DesktopAppearancePreference) {
      if (source === next) return;
      source = next;
      emitter.emit("updated");
    },
    get shouldUseDarkColors() {
      if (source === "dark") return true;
      if (source === "light") return false;
      return osDark;
    },
    on: (event, listener) => emitter.on(event, listener),
    off: (event, listener) => emitter.off(event, listener),
    setOsDark: (dark: boolean) => {
      osDark = dark;
      emitter.emit("updated");
    },
  };
}

describe("desktop appearance sync", () => {
  it("restores saved dark appearance on startup and syncs subsequent switches", async () => {
    const userData = await mkdtemp(path.join(tmpdir(), "rakazo-appearance-"));
    try {
      await expect(readUiAppearance(userData)).resolves.toBeNull();
      const firstTheme = createFakeTheme(false);
      expect(startDesktopAppearance(await readUiAppearance(userData), firstTheme)).toBe("system");
      expect(firstTheme.themeSource).toBe("system");

      const handle = createAppearanceHandler(
        (pref) => writeUiAppearance(userData, pref),
        firstTheme,
      );
      await handle({}, "dark");
      expect(firstTheme.themeSource).toBe("dark");
      expect(firstTheme.shouldUseDarkColors).toBe(true);
      await expect(readUiAppearance(userData)).resolves.toBe("dark");

      // Next launch reads disk and applies dark theme before any window is built.
      const relaunchTheme = createFakeTheme(false);
      expect(startDesktopAppearance(await readUiAppearance(userData), relaunchTheme)).toBe("dark");
      expect(relaunchTheme.themeSource).toBe("dark");

      const save = vi.fn(async () => undefined);
      const nextHandle = createAppearanceHandler(save, relaunchTheme);
      await nextHandle({}, "bogus");
      expect(save).not.toHaveBeenCalled();
      expect(relaunchTheme.themeSource).toBe("dark");

      await nextHandle({}, "system");
      expect(relaunchTheme.themeSource).toBe("system");
      expect(relaunchTheme.shouldUseDarkColors).toBe(false);
    } finally {
      await rm(userData, { recursive: true, force: true });
    }
  });

  it("forces dark chrome while setup is visible and restores the app preference afterwards", async () => {
    const theme = createFakeTheme(false);
    startDesktopAppearance("light", theme);
    expect(theme.themeSource).toBe("light");

    setSetupAppearance(true, theme);
    expect(theme.themeSource).toBe("dark");
    expect(appWindowUsesDarkColors(theme)).toBe(false);

    setSetupAppearance(false, theme);
    expect(theme.themeSource).toBe("light");

    // If setup closes with system preference, system returns without sticking on dark.
    const handle = createAppearanceHandler(async () => undefined, theme);
    await handle({}, "system");
    setSetupAppearance(true, theme);
    expect(theme.themeSource).toBe("dark");
    setSetupAppearance(false, theme);
    expect(theme.themeSource).toBe("system");
  });

  it("caches OS app colors uniformly and picks the right launch background on OS theme shifts", () => {
    const theme = createFakeTheme(false);
    startDesktopAppearance("system", theme);
    expect(systemUsesDarkColors(theme)).toBe(false);
    theme.themeSource = "dark";
    expect(systemUsesDarkColors(theme)).toBe(false);
    theme.themeSource = "system";
    theme.setOsDark(true);
    expect(systemUsesDarkColors(theme)).toBe(true);

    // Forced dark app keeps its dark launch background even if OS switched to light since last launch.
    const lightOsWithDarkApp = createFakeTheme(false);
    startDesktopAppearance("dark", lightOsWithDarkApp);
    expect(appWindowUsesDarkColors(lightOsWithDarkApp)).toBe(true);
    expect(
      appWindowBackground(
        { color: "#0A0A0A", systemUsesDarkColors: true },
        appWindowUsesDarkColors(lightOsWithDarkApp),
      ),
    ).toBe("#0A0A0A");
    expect(appWindowBackground(null, appWindowUsesDarkColors(lightOsWithDarkApp))).toBe("#0A0A0A");

    // Forced light app keeps a light launch background even if OS switched to dark.
    const darkOsWithLightApp = createFakeTheme(true);
    startDesktopAppearance("light", darkOsWithLightApp);
    expect(appWindowUsesDarkColors(darkOsWithLightApp)).toBe(false);
    expect(
      appWindowBackground(
        { color: "#FFFFFF", systemUsesDarkColors: false },
        appWindowUsesDarkColors(darkOsWithLightApp),
      ),
    ).toBe("#FFFFFF");
  });
});
