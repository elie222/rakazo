import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { afterEach, expect, it, vi } from "vitest";
import { appWindowTargets, desktop, permissionTarget } from "../desktop-state.js";
import {
  commitServerWindow,
  hasOtherServerWindow,
  managedWindowOpen,
  matchingServerWindow,
  notificationTarget,
  openServerUrls,
  restoreServerWindow,
  selectServerWindow,
  usesManagedRenderer,
  warmWindows,
  windowForServer,
} from "./server-windows.js";

afterEach(() => {
  for (const url of openServerUrls()) windowForServer(url)?.destroy();
  desktop.currentSetup = null;
  desktop.currentTargetUrl = null;
  desktop.savedServers = [];
});

function fixture() {
  const closed = vi.fn();
  let focused: BrowserWindow | null = null;
  function open(serverUrl: string, alongside: boolean, mode: "new" | "existing" = "existing") {
    let visible = true;
    let destroyed = false;
    const events = new EventEmitter();
    const win = Object.assign(events, {
      webContents: {},
      isFocused: () => focused === win,
      isVisible: () => visible,
      isMinimized: () => false,
      hide: () => {
        visible = false;
      },
      isDestroyed: () => destroyed,
      destroy: () => {
        destroyed = true;
        focused = null;
        events.emit("closed");
      },
      focus: () => {
        focused = win;
        events.emit("focus");
      },
    }) as unknown as BrowserWindow;
    desktop.replacedAppWindow = desktop.mainWindow;
    desktop.mainWindow = win;
    desktop.currentSetup = { mode, serverUrl };
    desktop.currentTargetUrl = serverUrl;
    appWindowTargets.set(win, serverUrl);
    focused = win;
    commitServerWindow(alongside, selectServerWindow, closed);
    return win;
  }

  return { open, closed };
}

it("replaces the selected server even when the setup owner closed mid-edit", () => {
  const { open } = fixture();
  const url = "https://one.example";
  const first = open(url, false);
  const replacement = open(url, true);
  expect(first.isDestroyed()).toBe(true);
  expect(windowForServer(url)).toBe(replacement);
  expect(openServerUrls()).toEqual([url]);
});

it("disposes a warm hidden window instead of reopening it alongside another server", () => {
  const { open } = fixture();
  const first = open("https://one.example", false);
  warmWindows.add(first);
  first.hide();
  open("https://two.example", true);
  expect(first.isDestroyed()).toBe(true);
});

it("uses the replacement mode for a local renderer while preserving a background managed server", () => {
  const { open } = fixture();
  const url = "http://localhost:45173";
  open(url, false, "new");
  open("https://other.example", true);
  expect(usesManagedRenderer(url)).toBe(true);
  desktop.currentSetup = { mode: "existing", serverUrl: url };
  expect(usesManagedRenderer(url)).toBe(false);
  expect(usesManagedRenderer(url, true)).toBe(true);
  open(url, true, "existing");
  expect(usesManagedRenderer(url, true)).toBe(false);
});

it("rechecks the local stack only when the retained managed window closes", () => {
  const { open, closed } = fixture();
  const managed = open("http://localhost:45173", false, "new");
  open("https://two.example", true);
  expect(managedWindowOpen()).toBe(true);
  expect(closed).not.toHaveBeenCalled();
  managed.destroy();
  expect(closed).toHaveBeenCalledExactlyOnceWith("new", "http://localhost:45173");
  expect(openServerUrls()).toEqual(["https://two.example"]);
});

it("replaces only the background window whose connection settings changed", () => {
  const { open } = fixture();
  const serverUrl = "https://one.example";
  const first = open(serverUrl, false);
  const other = open("https://two.example", true);
  expect(matchingServerWindow({ mode: "existing", serverUrl })).toBe(first);
  expect(
    matchingServerWindow({ mode: "existing", serverUrl, headers: { "X-Proxy": "changed" } }),
  ).toBeUndefined();
  const replacement = open(serverUrl, true);
  expect(first.isDestroyed()).toBe(true);
  expect(other.isDestroyed()).toBe(false);
  expect(windowForServer(serverUrl)).toBe(replacement);
});

it("targets the original setup window after another server takes focus", () => {
  const { open } = fixture();
  const owner = open("https://one.example", false);
  const other = open("https://two.example", true);
  expect(permissionTarget()?.webContents).toBe(other.webContents);
  selectServerWindow(owner);
  expect(permissionTarget()?.webContents).toBe(owner.webContents);
  const replacement = open("https://three.example", false);
  expect(owner.isDestroyed()).toBe(true);
  expect(other.isDestroyed()).toBe(false);
  expect(desktop.mainWindow).toBe(replacement);
});

it("discards an unsaved destination when the source closed and another server survives", () => {
  const { open } = fixture();
  const survivor = open("https://one.example", false);
  const source = open("https://two.example", true);
  const previousSetup = desktop.currentSetup;
  const previousUrl = desktop.currentTargetUrl;
  const unsaved = { destroy: vi.fn(), isDestroyed: () => false };
  desktop.replacedAppWindow = source;
  desktop.mainWindow = unsaved as unknown as BrowserWindow;
  desktop.currentTargetUrl = "https://three.example";
  desktop.currentSetup = { mode: "existing", serverUrl: desktop.currentTargetUrl };
  source.destroy();
  expect(restoreServerWindow(previousSetup, previousUrl)).toBe(survivor);
  expect(unsaved.destroy).toHaveBeenCalledOnce();
  expect(desktop.mainWindow).toBe(survivor);
  expect(desktop.currentTargetUrl).toBe("https://one.example");
  expect(desktop.savedServers.map((server) => server.serverUrl)).toEqual(["https://two.example"]);
});

it("keeps servers independent across focus, replacement and close", () => {
  const { open } = fixture();
  const first = open("https://one.example", false);
  const second = open("https://two.example", true);
  expect(windowForServer("https://one.example")).toBe(first);
  expect(hasOtherServerWindow(second)).toBe(true);
  expect(notificationTarget("https://one.example/chat")?.webContents).toBe(first.webContents);
  expect(permissionTarget()?.webContents).toBe(second.webContents);
  first.focus();
  expect(permissionTarget()?.webContents).toBe(first.webContents);
  expect(desktop.currentSetup?.serverUrl).toBe("https://one.example");
  expect(desktop.savedServers.map((server) => server.serverUrl)).toEqual(["https://two.example"]);

  const third = open("https://three.example", false);
  expect(first.isDestroyed()).toBe(true);
  expect(second.isDestroyed()).toBe(false);
  expect(notificationTarget("https://one.example")).toBeNull();
  third.destroy();
  expect(desktop.mainWindow).toBe(second);
  expect(desktop.currentTargetUrl).toBe("https://two.example");
  expect(hasOtherServerWindow(second)).toBe(false);
});
