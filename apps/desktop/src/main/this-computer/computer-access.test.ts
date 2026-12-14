import { deferred } from "@rakazo/core/test-async";
import type { BrowserWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appWindowTargets, desktop } from "../desktop-state.js";
import type { IpcCaller } from "../ipc/ipc.js";
import { createComputerAccessHandler } from "./computer-access.js";
import type { HostSaveOptions } from "./local-settings.js";
import { createLocalComputerChoice } from "./local-settings.js";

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

  it("grant-keeps-native-access-off-until-save-resolves", async () => {
    const fresh = managedDesktop(false);
    const started = deferred<void>();
    const save = deferred<void>();
    const persist = vi.fn(async () => {
      started.resolve();
      await save.promise;
    });
    const granting = accessHandler(persist)(fresh.event);
    await started.promise;
    expect(fresh.host.grant).not.toHaveBeenCalled();
    expect(fresh.host.activate).not.toHaveBeenCalled();
    expect(fresh.host.isEnabled()).toBe(false);
    save.resolve();
    expect(await granting).toBe(true);
    expect(persist).toHaveBeenCalledExactlyOnceWith({ newGrant: true });
    expect(fresh.host.grant).toHaveBeenCalledOnce();
    expect(fresh.host.activate).toHaveBeenCalledExactlyOnceWith(true);
    expect(fresh.host.isEnabled()).toBe(true);
  });

  it("failed-fresh-grant-save-never-enables-native-access", async () => {
    const fresh = managedDesktop(false);
    const persist = vi.fn(async () => {
      throw new Error("Could not save local computer choice");
    });
    await expect(accessHandler(persist)(fresh.event)).rejects.toThrow(
      "Could not save local computer choice",
    );
    expect(persist).toHaveBeenCalledExactlyOnceWith({ newGrant: true });
    expect(fresh.host.grant).not.toHaveBeenCalled();
    expect(fresh.host.activate).not.toHaveBeenCalled();
    expect(fresh.host.revoke).not.toHaveBeenCalled();
    expect(fresh.host.isEnabled()).toBe(false);
  });

  it("revoke-during-pending-grant-save-leaves-native-off", async () => {
    const fresh = managedDesktop(false);
    const started = deferred<void>();
    const grantSave = deferred<void>();
    const saved: Array<{ host: string; newGrant: boolean | undefined }> = [];
    const choice = createLocalComputerChoice({
      save: async (host, options) => {
        if (host === "this-mac") {
          started.resolve();
          await grantSave.promise;
        }
        saved.push({ host, newGrant: options?.newGrant });
      },
      revoke: () => fresh.host.revoke(),
      settled: () => undefined,
    });
    const granting = accessHandler((options) => choice.persist("this-mac", options))(fresh.event);
    await started.promise;
    expect(fresh.host.grant).not.toHaveBeenCalled();
    expect(fresh.host.activate).not.toHaveBeenCalled();
    expect(fresh.host.isEnabled()).toBe(false);
    const revoking = choice.revoke();
    grantSave.resolve();
    expect(await granting).toBe(false);
    await revoking;
    expect(fresh.host.grant).not.toHaveBeenCalled();
    expect(fresh.host.activate).not.toHaveBeenCalled();
    expect(fresh.host.isEnabled()).toBe(false);
    expect(saved).toEqual([
      { host: "this-mac", newGrant: true },
      { host: "docker", newGrant: undefined },
    ]);
  });
});
