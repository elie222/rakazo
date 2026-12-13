import type { BrowserWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appWindowTargets, desktop } from "../desktop-state.js";
import type { IpcCaller } from "../ipc/ipc.js";
import { createComputerAccessHandler } from "./computer-access.js";
import type { HostSaveOptions } from "./local-settings.js";

const dialog = vi.hoisted(() => ({
  showMessageBox: vi.fn(async () => ({ response: 1 })),
}));
vi.mock("electron", () => ({
  app: { dock: { bounce: vi.fn() }, on: vi.fn(), getPath: () => "/tmp/rakazo-user-data" },
  dialog,
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  crashReporter: { start: vi.fn() },
  webContents: { getAllWebContents: () => [] },
}));

const pageUrl = "http://127.0.0.1:5173/";

function managedDesktop(enabledAtStart: boolean) {
  let enabled = enabledAtStart;
  const frame = { url: pageUrl };
  const webContents = { isDestroyed: () => false, mainFrame: frame };
  const win = { isDestroyed: () => false, webContents } as unknown as BrowserWindow;
  desktop.mainWindow = win;
  desktop.currentSetup = { mode: "new", serverUrl: pageUrl };
  appWindowTargets.set(win, pageUrl);
  desktop.localStack = {
    webUrl: () => pageUrl,
    matchesDesiredStack: async () => true,
  } as typeof desktop.localStack;
  const host = {
    isEnabled: () => enabled,
    activate: vi.fn(),
    grant: vi.fn(async () => {
      enabled = true;
    }),
    revoke: vi.fn(async () => {
      enabled = false;
    }),
  };
  desktop.hostComputer = host as unknown as typeof desktop.hostComputer;
  return { event: { sender: webContents, senderFrame: frame } as unknown as IpcCaller, host };
}

function accessHandler(persistHostChoice: (options?: HostSaveOptions) => Promise<void>) {
  return createComputerAccessHandler({
    isSwitching: () => false,
    persistHostChoice,
    installApplicationMenu: () => undefined,
    prepareAccess: async () => undefined,
  });
}

afterEach(() => {
  desktop.mainWindow = null;
  desktop.currentSetup = null;
  desktop.hostComputer = undefined;
  dialog.showMessageBox.mockClear();
});

describe("computer access grant", () => {
  it("marks a fresh grant and not a save while access is already on", async () => {
    const fresh = managedDesktop(false);
    const persist = vi.fn(async () => undefined);
    expect(await accessHandler(persist)(fresh.event)).toBe(true);
    expect(persist).toHaveBeenCalledExactlyOnceWith({ newGrant: true });
    expect(fresh.host.grant).toHaveBeenCalledOnce();
    expect(dialog.showMessageBox).toHaveBeenCalledOnce();

    dialog.showMessageBox.mockClear();
    const again = managedDesktop(true);
    const resave = vi.fn(async () => undefined);
    expect(await accessHandler(resave)(again.event)).toBe(true);
    expect(resave.mock.calls).toEqual([[]]);
    expect(again.host.grant).not.toHaveBeenCalled();
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it("revokes native access when saving a fresh grant fails", async () => {
    const fresh = managedDesktop(false);
    const persist = vi.fn(async () => {
      throw new Error("Could not save local computer choice");
    });
    await expect(accessHandler(persist)(fresh.event)).rejects.toThrow(
      "Could not save local computer choice",
    );
    expect(persist).toHaveBeenCalledExactlyOnceWith({ newGrant: true });
    expect(fresh.host.grant).toHaveBeenCalledOnce();
    expect(fresh.host.revoke).toHaveBeenCalledOnce();
    expect(fresh.host.isEnabled()).toBe(false);
  });
});
