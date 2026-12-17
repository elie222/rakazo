import path from "node:path";
import { bestEffort } from "@rakazo/logging";
import type { BrowserWindowConstructorOptions, Session } from "electron";
import { app, BrowserWindow, shell } from "electron";
import { appWindowTargets, isPointPage, pointAskWindow } from "../desktop-state.js";
import { safeExternalUrl } from "../setup/setup-config.js";
import { pointWindows } from "../windows/app-lifetime.js";
import { COMPOSER_SIZE, FRAME_INSET } from "./point-geometry.js";

let opened = 0;
const POINT_ASK_WINDOW_ARGUMENT = "--rakazo-point-ask";

export function floatingWindow(
  options: BrowserWindowConstructorOptions,
  preload: string,
  level: "screen-saver" | "pop-up-menu",
) {
  const win = new BrowserWindow({
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    ...(process.platform === "darwin" ? { type: "panel" } : {}),
    ...options,
    webPreferences: {
      preload: path.join(import.meta.dirname, preload),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      devTools: !app.isPackaged,
      ...options.webPreferences,
    },
  });
  pointWindows.add(win);
  win.on("page-title-updated", (event) => event.preventDefault());
  win.setAlwaysOnTop(true, level);
  if (process.platform !== "linux") win.setContentProtection(true);
  win.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });
  win.webContents.on("render-process-gone", () => {
    if (!win.isDestroyed()) win.destroy();
  });
  return win;
}

export function openPointAskWindow(targetUrl: string, session: Session) {
  const origin = new URL(targetUrl).origin;
  const win = floatingWindow(
    {
      ...COMPOSER_SIZE,
      hasShadow: FRAME_INSET === 0,
      title: `Rakazo Point and Ask ${++opened}`,
      roundedCorners: true,
      webPreferences: { session, additionalArguments: [POINT_ASK_WINDOW_ARGUMENT] },
    },
    "preload.cjs",
    "screen-saver",
  );
  const contents = win.webContents;
  const stay = (event: Electron.Event<{ url: string; isMainFrame: boolean }>) => {
    if (!event.isMainFrame) return;
    if (isPointPage(event.url, origin)) return;
    event.preventDefault();
  };
  contents.on("will-navigate", stay);
  contents.once("did-finish-load", () => {
    contents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument && !win.isDestroyed()) win.destroy();
    });
  });
  contents.on("will-redirect", stay);
  contents.on("did-fail-load", (_event, code, _description, _url, main) => {
    if (main && code !== -3 && !win.isDestroyed()) win.destroy();
  });
  contents.setWindowOpenHandler(({ url }) => {
    const external = safeExternalUrl(url);
    if (external !== null) void bestEffort("point.external", shell.openExternal(external));
    return { action: "deny" };
  });
  appWindowTargets.set(win, targetUrl);
  pointAskWindow.current = win;
  win.once("closed", () => {
    if (pointAskWindow.current === win) pointAskWindow.current = null;
  });
  void win.loadURL(new URL("/app", origin).href).catch(() => {
    if (!win.isDestroyed()) win.destroy();
  });
  return win;
}
