import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readUiAppearances, writeUiAppearances } from "../setup/setup-store.js";
import { appWindowBackground } from "../windows/window-options.js";
import type { DesktopAppearancePreference, DesktopThemeTarget } from "./appearance.js";
import {
  abandonPendingAppearance,
  appWindowUsesDarkColors,
  bindPendingAppearanceSender,
  clearAppearanceForSender,
  commitPendingAppearance,
  createAppearanceHandler,
  isSetupAppearanceForced,
  preparePendingAppearance,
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
  it("persists per-server preferences and never leaks one server's theme into another", async () => {
    const userData = await mkdtemp(path.join(tmpdir(), "rakazo-appearance-"));
    try {
      const save = (appearances: Readonly<Record<string, DesktopAppearancePreference>>) =>
        writeUiAppearances(userData, appearances);
      const firstTheme = createFakeTheme(false);
      startDesktopAppearance(await readUiAppearances(userData), firstTheme, save);
      expect(firstTheme.themeSource).toBe("system");

      const serverA = {};
      expect(preparePendingAppearance("https://a.example.com/chat", firstTheme)).toBe("system");
      bindPendingAppearanceSender(serverA);
      const handle = createAppearanceHandler(save, firstTheme);
      await handle({ sender: serverA }, "dark");
      // Pending window updates the live frame, but disk stays clean until commit.
      expect(firstTheme.themeSource).toBe("dark");
      await expect(readUiAppearances(userData)).resolves.toEqual({});

      await commitPendingAppearance(firstTheme);
      await expect(readUiAppearances(userData)).resolves.toEqual({
        "https://a.example.com": "dark",
      });

      // Switching to an older server that never calls the bridge resets to OS "system".
      const legacyServerB = {};
      expect(preparePendingAppearance("https://legacy.example.com", firstTheme)).toBe("system");
      bindPendingAppearanceSender(legacyServerB);
      expect(firstTheme.themeSource).toBe("system");
      await commitPendingAppearance(firstTheme);
      expect(firstTheme.themeSource).toBe("system");
      await expect(readUiAppearances(userData)).resolves.toEqual({
        "https://a.example.com": "dark",
      });

      // Relaunching back onto server A restores dark before its window is created.
      const relaunchTheme = createFakeTheme(false);
      startDesktopAppearance(await readUiAppearances(userData), relaunchTheme, save);
      expect(preparePendingAppearance("https://a.example.com/chat", relaunchTheme)).toBe("dark");
      expect(relaunchTheme.themeSource).toBe("dark");
      const relaunchSender = {};
      bindPendingAppearanceSender(relaunchSender);
      await commitPendingAppearance(relaunchTheme);

      const relaunchHandle = createAppearanceHandler(save, relaunchTheme);
      await relaunchHandle({ sender: relaunchSender }, "bogus");
      expect(relaunchTheme.themeSource).toBe("dark");

      await relaunchHandle({ sender: relaunchSender }, "system");
      expect(relaunchTheme.themeSource).toBe("system");
      await expect(readUiAppearances(userData)).resolves.toEqual({});
    } finally {
      await rm(userData, { recursive: true, force: true });
    }
  });

  it("restores the previous window and ignores late pending calls when a switch fails", async () => {
    const save = vi.fn(async () => undefined);
    const theme = createFakeTheme(false);
    startDesktopAppearance({ "https://a.example.com": "light" }, theme, save);

    const windowA = {};
    preparePendingAppearance("https://a.example.com", theme);
    bindPendingAppearanceSender(windowA);
    await commitPendingAppearance(theme);
    expect(theme.themeSource).toBe("light");
    expect(save).not.toHaveBeenCalled();

    // Pending replacement server B reports dark, then fails before commit.
    const windowB = {};
    preparePendingAppearance("https://b.example.com", theme);
    bindPendingAppearanceSender(windowB);
    const handle = createAppearanceHandler(save, theme);
    await handle({ sender: windowB }, "dark");
    expect(theme.themeSource).toBe("dark");
    expect(save).not.toHaveBeenCalled();

    abandonPendingAppearance(windowA, theme);
    expect(theme.themeSource).toBe("light");
    expect(save).not.toHaveBeenCalled();

    // Late calls from the failed replacement window cannot mutate or persist state.
    await handle({ sender: windowB }, "dark");
    expect(theme.themeSource).toBe("light");
    expect(save).not.toHaveBeenCalled();

    // First-run failed switch with no surviving window resets to OS system.
    abandonPendingAppearance(null, theme);
    expect(theme.themeSource).toBe("system");
  });

  it("forces dark chrome while setup is visible and restores the app preference afterwards", async () => {
    const theme = createFakeTheme(false);
    startDesktopAppearance({ "https://a.example.com": "light" }, theme);
    const sender = {};
    preparePendingAppearance("https://a.example.com", theme);
    bindPendingAppearanceSender(sender);
    await commitPendingAppearance(theme);
    expect(theme.themeSource).toBe("light");
    expect(isSetupAppearanceForced()).toBe(false);

    setSetupAppearance(true, theme);
    expect(isSetupAppearanceForced()).toBe(true);
    expect(theme.themeSource).toBe("dark");
    expect(appWindowUsesDarkColors(theme)).toBe(false);

    setSetupAppearance(false, theme);
    expect(isSetupAppearanceForced()).toBe(false);
    expect(theme.themeSource).toBe("light");

    const handle = createAppearanceHandler(async () => undefined, theme);
    await handle({ sender }, "system");
    setSetupAppearance(true, theme);
    expect(theme.themeSource).toBe("dark");
    setSetupAppearance(false, theme);
    expect(theme.themeSource).toBe("system");
  });

  it("caches OS app colors uniformly and picks the right launch background on OS theme shifts", async () => {
    const theme = createFakeTheme(false);
    startDesktopAppearance({}, theme);
    expect(systemUsesDarkColors(theme)).toBe(false);
    theme.themeSource = "dark";
    expect(systemUsesDarkColors(theme)).toBe(false);
    theme.themeSource = "system";
    theme.setOsDark(true);
    expect(systemUsesDarkColors(theme)).toBe(true);

    // Forced dark app keeps its dark launch background even if OS switched to light since last launch.
    const lightOsWithDarkApp = createFakeTheme(false);
    startDesktopAppearance({ "https://dark.example.com": "dark" }, lightOsWithDarkApp);
    preparePendingAppearance("https://dark.example.com", lightOsWithDarkApp);
    expect(appWindowUsesDarkColors(lightOsWithDarkApp)).toBe(true);
    expect(
      appWindowBackground(
        { color: "#0A0A0A", systemUsesDarkColors: true },
        appWindowUsesDarkColors(lightOsWithDarkApp),
      ),
    ).toBe("#0A0A0A");
    expect(appWindowBackground(null, appWindowUsesDarkColors(lightOsWithDarkApp))).toBe("#0A0A0A");

    // Closing the active window clears in-memory theme state back to OS system.
    const sender = {};
    bindPendingAppearanceSender(sender);
    await commitPendingAppearance(lightOsWithDarkApp);
    clearAppearanceForSender(sender, lightOsWithDarkApp);
    expect(lightOsWithDarkApp.themeSource).toBe("system");
  });
});
