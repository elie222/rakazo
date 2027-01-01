import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deferred } from "@rakazo/core/test-async";
import type { BrowserWindow } from "electron";
import { describe, expect, it, vi } from "vitest";
import { appWindowTargets, desktop } from "../desktop-state.js";
import { readUiAppearances, writeUiAppearances } from "../setup/setup-store.js";
import { commitServerWindow } from "../windows/server-windows.js";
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
  pendingAppearanceSave,
  preparePendingAppearance,
  setSetupAppearance,
  startDesktopAppearance,
  systemUsesDarkColors,
  withDeferredThemeSync,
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

async function withTempUserData<T>(work: (userData: string) => Promise<T>): Promise<T> {
  const userData = await mkdtemp(path.join(tmpdir(), "rakazo-appearance-"));
  try {
    return await work(userData);
  } finally {
    await rm(userData, { recursive: true, force: true });
  }
}

describe("desktop appearance sync", () => {
  it("defers persisting a pending window's appearance until commit", async () => {
    await withTempUserData(async (userData) => {
      const save = (appearances: Readonly<Record<string, DesktopAppearancePreference>>) =>
        writeUiAppearances(userData, appearances);
      const theme = createFakeTheme(false);
      startDesktopAppearance(await readUiAppearances(userData), theme, save);
      expect(theme.themeSource).toBe("system");

      const serverA = {};
      expect(preparePendingAppearance("https://a.example.com/chat", theme)).toBe("system");
      bindPendingAppearanceSender(serverA);
      const handle = createAppearanceHandler(save, theme);
      await handle({ sender: serverA }, "dark");
      expect(theme.themeSource).toBe("dark");
      await expect(readUiAppearances(userData)).resolves.toEqual({});

      await commitPendingAppearance(theme);
      await expect(readUiAppearances(userData)).resolves.toEqual({
        "https://a.example.com": "dark",
      });
    });
  });

  it("resets native frame to system when switching to an older server without bridge calls", async () => {
    const save = vi.fn(async () => undefined);
    const theme = createFakeTheme(false);
    startDesktopAppearance({ "https://a.example.com": "dark" }, theme, save);

    const serverA = {};
    preparePendingAppearance("https://a.example.com/chat", theme);
    bindPendingAppearanceSender(serverA);
    await commitPendingAppearance(theme);
    expect(theme.themeSource).toBe("dark");

    const legacyServerB = {};
    expect(preparePendingAppearance("https://legacy.example.com", theme)).toBe("system");
    bindPendingAppearanceSender(legacyServerB);
    expect(theme.themeSource).toBe("system");
    await commitPendingAppearance(theme);
    expect(theme.themeSource).toBe("system");
    expect(save).not.toHaveBeenCalled();
  });

  it("restores saved dark appearance on relaunch before window creation", async () => {
    await withTempUserData(async (userData) => {
      await writeUiAppearances(userData, { "https://a.example.com": "dark" });
      const theme = createFakeTheme(false);
      startDesktopAppearance(await readUiAppearances(userData), theme);
      expect(preparePendingAppearance("https://a.example.com/chat", theme)).toBe("dark");
      expect(theme.themeSource).toBe("dark");
    });
  });

  it("ignores invalid appearance values and clears saved overrides when reset to system", async () => {
    await withTempUserData(async (userData) => {
      const save = (appearances: Readonly<Record<string, DesktopAppearancePreference>>) =>
        writeUiAppearances(userData, appearances);
      await writeUiAppearances(userData, { "https://a.example.com": "dark" });
      const theme = createFakeTheme(false);
      startDesktopAppearance(await readUiAppearances(userData), theme, save);
      const sender = {};
      preparePendingAppearance("https://a.example.com/chat", theme);
      bindPendingAppearanceSender(sender);
      await commitPendingAppearance(theme);

      const handle = createAppearanceHandler(save, theme);
      await handle({ sender }, "bogus");
      expect(theme.themeSource).toBe("dark");
      await expect(readUiAppearances(userData)).resolves.toEqual({
        "https://a.example.com": "dark",
      });

      await handle({ sender }, "system");
      expect(theme.themeSource).toBe("system");
      await expect(readUiAppearances(userData)).resolves.toEqual({});
    });
  });

  it("flushes rapid queued appearance changes so the latest value survives restart", async () => {
    const firstWrite = deferred<void>();
    const writes: Array<Readonly<Record<string, DesktopAppearancePreference>>> = [];
    const save = vi.fn((appearances: Readonly<Record<string, DesktopAppearancePreference>>) => {
      writes.push(appearances);
      return writes.length === 1 ? firstWrite.promise : Promise.resolve();
    });
    const theme = createFakeTheme(false);
    startDesktopAppearance({}, theme, save);

    const sender = {};
    preparePendingAppearance("https://a.example.com", theme);
    bindPendingAppearanceSender(sender);
    await commitPendingAppearance(theme);

    const handle = createAppearanceHandler(save, theme);
    const pendingDark = handle({ sender }, "dark");
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));

    const pendingLight = handle({ sender }, "light");

    firstWrite.resolve();
    await pendingDark;
    await pendingLight;

    expect(writes).toEqual([
      { "https://a.example.com": "dark" },
      { "https://a.example.com": "light" },
    ]);
  });

  it("retries a previously failed save when switching to another server using system", async () => {
    let failFirst = true;
    const writes: Array<Readonly<Record<string, DesktopAppearancePreference>>> = [];
    const save = vi.fn(
      async (appearances: Readonly<Record<string, DesktopAppearancePreference>>) => {
        if (failFirst) {
          failFirst = false;
          throw new Error("disk full");
        }
        writes.push(appearances);
      },
    );
    const theme = createFakeTheme(false);
    startDesktopAppearance({}, theme, save);

    const windowA = {};
    preparePendingAppearance("https://a.example.com", theme);
    bindPendingAppearanceSender(windowA);
    await commitPendingAppearance(theme);

    const handle = createAppearanceHandler(save, theme);
    await handle({ sender: windowA }, "dark");
    expect(writes).toEqual([]);

    const windowB = {};
    preparePendingAppearance("https://b.example.com", theme);
    bindPendingAppearanceSender(windowB);
    await commitPendingAppearance(theme);

    expect(save).toHaveBeenCalledTimes(2);
    expect(writes).toEqual([{ "https://a.example.com": "dark" }]);
  });

  it("exposes an in-flight save promise so quit waits for it before clearing", async () => {
    const firstWrite = deferred<void>();
    const save = vi.fn(() => firstWrite.promise);
    const theme = createFakeTheme(false);
    startDesktopAppearance({}, theme, save);
    expect(pendingAppearanceSave()).toBeNull();

    const sender = {};
    preparePendingAppearance("https://a.example.com", theme);
    bindPendingAppearanceSender(sender);
    await createAppearanceHandler(save, theme)({ sender }, "dark");
    void commitPendingAppearance(theme);

    const inFlight = pendingAppearanceSave();
    expect(inFlight).not.toBeNull();
    firstWrite.resolve();
    await inFlight;
    expect(pendingAppearanceSave()).toBeNull();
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

  it("keeps System tied to the OS when another server chooses dark and regains focus", async () => {
    const theme = createFakeTheme(false);
    const system = "https://system.example";
    const dark = "https://dark.example";
    startDesktopAppearance({ [dark]: "dark" }, theme);
    function open(url: string) {
      const events = Object.assign(new EventEmitter(), {
        webContents: {},
        isDestroyed: () => false,
      });
      const win = events as unknown as BrowserWindow;
      desktop.mainWindow = win;
      appWindowTargets.set(win, url);
      preparePendingAppearance(url, theme);
      bindPendingAppearanceSender(win.webContents);
      commitServerWindow(
        true,
        () => {},
        () => {},
      );
      return events;
    }
    const first = open(system);
    await commitPendingAppearance(theme);
    const second = open(dark);
    try {
      expect(theme.themeSource).toBe("system");
      await commitPendingAppearance(theme);
      for (const [url, sender] of [
        [system, first.webContents],
        [dark, second.webContents],
      ] as const) {
        preparePendingAppearance(url, theme);
        bindPendingAppearanceSender(sender);
        await commitPendingAppearance(theme);
        expect(theme.shouldUseDarkColors).toBe(false);
      }
      expect(appWindowUsesDarkColors(theme)).toBe(true);
      setSetupAppearance(true, theme);
      expect(theme.themeSource).toBe("system");
      setSetupAppearance(false, theme);
      first.emit("closed");
      clearAppearanceForSender(first.webContents, theme);
      expect(theme.themeSource).toBe("dark");
    } finally {
      first.emit("closed");
      second.emit("closed");
      clearAppearanceForSender(second.webContents, theme);
    }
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

    // OS changes occurring while setup is open refresh the cached OS color on exit.
    setSetupAppearance(true, theme);
    theme.setOsDark(true);
    expect(systemUsesDarkColors(theme)).toBe(false);
    setSetupAppearance(false, theme);
    expect(systemUsesDarkColors(theme)).toBe(true);
    expect(appWindowUsesDarkColors(theme)).toBe(true);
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

  it("defers nativeTheme.themeSource writes inside withDeferredThemeSync until the next turn", async () => {
    const theme = createFakeTheme(false);
    startDesktopAppearance({}, theme);
    setSetupAppearance(true, theme);
    expect(theme.themeSource).toBe("dark");

    withDeferredThemeSync(() => {
      setSetupAppearance(false, theme);
      expect(isSetupAppearanceForced()).toBe(false);
      // Must not synchronously mutate themeSource while a window is emitting "closed".
      expect(theme.themeSource).toBe("dark");
    });
    expect(theme.themeSource).toBe("dark");

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(theme.themeSource).toBe("system");
  });
});
