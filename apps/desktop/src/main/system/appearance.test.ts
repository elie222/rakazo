import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readUiAppearance, writeUiAppearance } from "../setup/setup-store.js";
import type { DesktopAppearancePreference, DesktopThemeTarget } from "./appearance.js";
import {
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
    get shouldUseDarkColorsForSystemIntegratedUI() {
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
      expect(startDesktopAppearance(await readUiAppearance(userData), firstTheme, "win32")).toBe(
        "system",
      );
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
      expect(startDesktopAppearance(await readUiAppearance(userData), relaunchTheme, "win32")).toBe(
        "dark",
      );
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
    startDesktopAppearance("light", theme, "win32");
    expect(theme.themeSource).toBe("light");

    setSetupAppearance(true, theme);
    expect(theme.themeSource).toBe("dark");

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

  it("reports true OS dark mode independently from app theme overrides", () => {
    const winTheme = createFakeTheme(false);
    startDesktopAppearance("dark", winTheme, "win32");
    expect(winTheme.shouldUseDarkColors).toBe(true);
    expect(systemUsesDarkColors(winTheme, "win32")).toBe(false);
    winTheme.setOsDark(true);
    expect(systemUsesDarkColors(winTheme, "win32")).toBe(true);

    const linuxTheme = createFakeTheme(false);
    startDesktopAppearance("system", linuxTheme, "linux");
    expect(systemUsesDarkColors(linuxTheme, "linux")).toBe(false);
    linuxTheme.themeSource = "dark";
    expect(systemUsesDarkColors(linuxTheme, "linux")).toBe(false);
    linuxTheme.themeSource = "system";
    linuxTheme.setOsDark(true);
    expect(systemUsesDarkColors(linuxTheme, "linux")).toBe(true);
  });
});
