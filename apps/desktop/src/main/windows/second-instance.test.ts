import { EventEmitter } from "node:events";
import type { App, BrowserWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appWindowTargets, desktop } from "../desktop-state.js";
import { pageAppDeepLink } from "./deep-link.js";
import {
  registerDeepLinkHandlers,
  revealSecondInstanceWindow,
  secondInstanceWindow,
} from "./second-instance.js";
import { commitServerWindow } from "./server-windows.js";

function fakeWindow(overrides: Partial<BrowserWindow> = {}, currentUrl = "https://rakazo.example") {
  const loadURL = vi.fn(() => Promise.resolve());
  return {
    isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    webContents: {
      getURL: vi.fn(() => currentUrl),
      isLoadingMainFrame: vi.fn(() => false),
      loadURL,
    },
    ...overrides,
  } as unknown as BrowserWindow & {
    webContents: { getURL: ReturnType<typeof vi.fn>; loadURL: ReturnType<typeof vi.fn> };
  };
}

describe("second-instance window", () => {
  it("raises the setup window while onboarding is still open", () => {
    const setup = fakeWindow();
    const main = fakeWindow();
    expect(secondInstanceWindow(setup, main)).toBe(setup);
  });

  it("falls back to the main window once setup closed", () => {
    const setup = fakeWindow({ isDestroyed: () => true });
    const main = fakeWindow();
    expect(secondInstanceWindow(setup, main)).toBe(main);
    expect(secondInstanceWindow(null, main)).toBe(main);
  });

  it("returns nothing when every window is gone", () => {
    expect(secondInstanceWindow(null, null)).toBeNull();
    expect(secondInstanceWindow(null, fakeWindow({ isDestroyed: () => true }))).toBeNull();
  });

  it("restores a minimized window before showing and focusing it", () => {
    const win = fakeWindow({ isMinimized: () => true });
    revealSecondInstanceWindow(win);
    expect(win.restore).toHaveBeenCalledOnce();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
  });

  it("skips restore on a normal window", () => {
    const win = fakeWindow();
    revealSecondInstanceWindow(win);
    expect(win.restore).not.toHaveBeenCalled();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
  });
});

describe("desktop deep-link events", () => {
  function listen(initialArgv: string[] = []) {
    const app = new EventEmitter() as EventEmitter & Pick<App, "on">;
    const isOpening = vi.fn(() => false);
    const reopen = vi.fn();
    const onClosedPageServer = vi.fn();
    const handlers = registerDeepLinkHandlers(app, {
      initialArgv,
      isOpening,
      reopen,
      onClosedPageServer,
      onSsoLink: vi.fn(),
    });
    return {
      ...handlers,
      isOpening,
      reopen,
      onClosedPageServer,
      launch: (...argv: string[]) => app.emit("second-instance", {}, ["Rakazo", ...argv]),
      openUrl: (url: string) => {
        const preventDefault = vi.fn();
        app.emit("open-url", { preventDefault }, url);
        return preventDefault;
      },
    };
  }

  afterEach(() => {
    desktop.setupWindow = null;
    desktop.mainWindow = null;
    desktop.currentTargetUrl = null;
  });

  it("brings checkout back to the app without navigating the signed-in window", () => {
    const events = listen();
    const win = fakeWindow();
    desktop.mainWindow = win;
    expect(events.openUrl("rakazo://billing")).toHaveBeenCalled();
    events.launch("rakazo://billing/");
    expect(win.focus).toHaveBeenCalledTimes(2);
    expect(win.webContents.loadURL).not.toHaveBeenCalled();
  });

  it("reopens a closed window on checkout return without racing startup or an existing open", () => {
    const events = listen();
    events.openUrl("rakazo://billing");
    expect(events.reopen).not.toHaveBeenCalled();
    events.finishStartup();
    events.openUrl("rakazo://billing");
    expect(events.reopen).toHaveBeenCalledOnce();
    events.isOpening.mockReturnValue(true);
    events.openUrl("rakazo://billing/");
    expect(events.reopen).toHaveBeenCalledOnce();
  });

  it("opens a page only in the server window it belongs to", () => {
    const events = listen();
    events.finishStartup();
    const url = "https://one.example";
    const owner = Object.assign(new EventEmitter(), fakeWindow());
    desktop.mainWindow = owner;
    appWindowTargets.set(owner, url);
    commitServerWindow(
      false,
      () => {},
      () => {},
    );
    const other = fakeWindow();
    desktop.mainWindow = other;
    desktop.currentTargetUrl = "https://two.example";
    try {
      events.openUrl(pageAppDeepLink(url, "bot-1", "page-1"));
      expect(owner.focus).toHaveBeenCalledOnce();
      expect(owner.webContents.loadURL).toHaveBeenCalledExactlyOnceWith(
        "https://one.example/app/bot-1?page=page-1",
      );
      events.launch(pageAppDeepLink("https://closed.example", "bot-2", "page-2"));
      events.applyPending();
      expect(events.onClosedPageServer).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ botId: "bot-2" }),
      );
      expect(other.focus).not.toHaveBeenCalled();
      expect(other.webContents.loadURL).not.toHaveBeenCalled();
    } finally {
      owner.emit("closed");
    }
  });

  it("reuses the signed-in window for a second-instance launch", () => {
    const events = listen();
    events.finishStartup();
    const win = fakeWindow({ isMinimized: () => true });
    desktop.mainWindow = win;
    desktop.currentTargetUrl = "https://rakazo.example:8443";

    events.launch("rakazo://app/bot-99?m=abc");

    expect(win.restore).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
    expect(win.webContents.loadURL).toHaveBeenCalledExactlyOnceWith(
      "https://rakazo.example:8443/app/bot-99?m=abc",
    );
  });

  it("defers Point and Ask until startup, then activates without reopening the app", () => {
    const events = listen(["Rakazo", "--point-ask"]);
    const activate = vi.fn();
    events.launch("--point-ask");
    events.finishStartup(activate);
    expect(activate).toHaveBeenCalledOnce();
    events.launch("--point-ask");
    expect(activate).toHaveBeenCalledTimes(2);
    expect(events.reopen).not.toHaveBeenCalled();
  });

  it("opens a cold-start argument once startup finishes", () => {
    const events = listen(["Rakazo", "rakazo://app/cold"]);
    const win = fakeWindow();
    desktop.mainWindow = win;
    desktop.currentTargetUrl = "https://rakazo.example";

    events.applyPending();
    expect(win.webContents.loadURL).not.toHaveBeenCalled();
    events.finishStartup();
    events.applyPending();
    expect(win.webContents.loadURL).toHaveBeenCalledExactlyOnceWith(
      "https://rakazo.example/app/cold",
    );
  });

  it("keeps the latest link while setup or a server switch is still in progress", () => {
    const events = listen();
    events.finishStartup();
    const win = fakeWindow();
    const setup = fakeWindow();
    desktop.mainWindow = win;
    desktop.setupWindow = setup;
    desktop.currentTargetUrl = "https://previous.example";

    events.launch("rakazo://app/first");
    expect(setup.focus).toHaveBeenCalledOnce();
    expect(win.webContents.loadURL).not.toHaveBeenCalled();

    desktop.setupWindow = null;
    events.isOpening.mockReturnValue(true);
    events.launch("rakazo://app/latest");
    expect(win.webContents.loadURL).not.toHaveBeenCalled();

    desktop.currentTargetUrl = "https://rakazo.example";
    events.isOpening.mockReturnValue(false);
    events.applyPending();
    expect(win.webContents.loadURL).toHaveBeenCalledExactlyOnceWith(
      "https://rakazo.example/app/latest",
    );
  });

  it("waits for startup before reopening a closed app for a macOS URL", () => {
    const events = listen();
    expect(events.openUrl("rakazo://app/early")).toHaveBeenCalledOnce();
    expect(events.reopen).not.toHaveBeenCalled();
    events.finishStartup();

    events.openUrl("rakazo://app/reopen");
    expect(events.reopen).toHaveBeenCalledOnce();

    const win = fakeWindow();
    desktop.mainWindow = win;
    desktop.currentTargetUrl = "https://rakazo.example";
    events.applyPending();
    expect(win.webContents.loadURL).toHaveBeenCalledExactlyOnceWith(
      "https://rakazo.example/app/reopen",
    );
  });

  it("preserves duplicate-launch focus and ignores unsupported macOS URLs", () => {
    const events = listen();
    events.finishStartup();
    const win = fakeWindow();
    desktop.mainWindow = win;

    events.launch("--regular-launch");
    expect(events.openUrl("rakazo://billing/unknown")).not.toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalledOnce();
    expect(win.webContents.loadURL).not.toHaveBeenCalled();
  });

  it("hands a sign-in return to the browser sign-in, from macOS or a second launch, without raising an unrelated window", () => {
    const app = new EventEmitter() as EventEmitter & Pick<App, "on">;
    const onSsoLink = vi.fn();
    registerDeepLinkHandlers(app, {
      initialArgv: [],
      isOpening: () => false,
      reopen: vi.fn(),
      onClosedPageServer: vi.fn(),
      onSsoLink,
    });
    const win = fakeWindow({ isMinimized: () => true });
    desktop.mainWindow = win;
    const query = "?nonce=6f1c&returnTo=https%3A%2F%2Frakazo.example%2Fapp&code=code_1";

    app.emit("open-url", { preventDefault: vi.fn() }, `rakazo://sso${query}`);
    app.emit("second-instance", {}, ["Rakazo.exe", `rakazo://sso/${query}`]);
    expect(onSsoLink).toHaveBeenCalledTimes(2);
    expect(onSsoLink).toHaveBeenLastCalledWith({
      nonce: "6f1c",
      returnTo: "https://rakazo.example/app",
      error: null,
      code: "code_1",
    });
    expect(win.restore).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
    expect(win.webContents.loadURL).not.toHaveBeenCalled();

    onSsoLink.mockClear();
    app.emit("open-url", { preventDefault: vi.fn() }, "rakazo://app/bot-1");
    expect(onSsoLink).not.toHaveBeenCalled();
  });

  it("schedules a single relaunch with stripped one-shot args when a second launch arrives mid-quit, except during an update install", () => {
    const relaunch = vi.fn();
    const app = Object.assign(new EventEmitter(), { relaunch }) as unknown as EventEmitter &
      Pick<App, "on" | "relaunch">;
    const reopen = vi.fn();
    registerDeepLinkHandlers(app, {
      initialArgv: ["Rakazo.exe", "--point-ask", "--opened-at-sign-in", "rakazo://app/old-bot"],
      isOpening: () => false,
      reopen,
      onClosedPageServer: vi.fn(),
      onSsoLink: vi.fn(),
    });
    desktop.quitting = true;
    desktop.installingUpdate = true;
    try {
      app.emit("second-instance", {}, ["Rakazo.exe"]);
      expect(relaunch).not.toHaveBeenCalled();

      desktop.installingUpdate = false;
      app.emit("second-instance", {}, ["Rakazo.exe", "rakazo://app/new-bot"]);
      app.emit("second-instance", {}, ["Rakazo.exe"]);
      expect(relaunch).toHaveBeenCalledOnce();
      expect(relaunch).toHaveBeenCalledWith({ args: ["rakazo://app/new-bot"] });
      expect(reopen).not.toHaveBeenCalled();
    } finally {
      desktop.quitting = false;
      desktop.installingUpdate = false;
    }
  });
});
