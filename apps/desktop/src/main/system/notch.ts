import { execFile } from "node:child_process";
import path from "node:path";
import type { DesktopNotchState } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import type { WebContents } from "electron";
import { app, BrowserWindow, screen } from "electron";
import { desktop } from "../desktop-state.js";
import { handleIpc } from "../ipc/ipc.js";
import type { NotchEdge } from "./notch-geometry.js";
import { edgeFor, NOTCH_PROBE, pickDisplayId, topCenter } from "./notch-geometry.js";

const SIZE = { width: 320, height: 260 };
const FOLLOW_DELAY_MS = 150;
const MAX_ROWS = 6;
const MAX_TEXT = 200;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 9999;
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_TEXT;

/** The page is not trusted: keep only what the Notch draws, or nothing when it is malformed. */
export function parseNotchState(value: unknown): DesktopNotchState | null {
  const { count, waiting, rows } = (value ?? {}) as Record<string, unknown>;
  if (!isCount(count) || !isCount(waiting) || !Array.isArray(rows)) return null;
  const parsed: DesktopNotchState["rows"] = [];
  for (const row of rows.slice(0, MAX_ROWS)) {
    const { chatKey, title, line, status } = (row ?? {}) as Record<string, unknown>;
    if (!isText(chatKey) || !isText(title) || !isText(line)) return null;
    if (status !== "working" && status !== "waiting") return null;
    parsed.push({ chatKey, title, line, status });
  }
  return { count, waiting, rows: parsed };
}

function createNotchWindow() {
  const isMac = process.platform === "darwin";
  const win = new BrowserWindow({
    ...SIZE,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // A non-activating panel that may sit over the menu bar (above the work area).
    ...(isMac ? { type: "panel", enableLargerThanScreen: true } : {}),
    webPreferences: {
      preload: path.join(import.meta.dirname, "notch-preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  // Above the menu bar on macOS and the taskbar on Windows.
  win.setAlwaysOnTop(true, isMac ? "status" : "screen-saver");
  // On every Space and over full-screen apps. Skipping the process-type switch keeps the Dock
  // icon and the app window from hiding while it is applied.
  if (isMac)
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
  // Clicks go through; the pointer's moves still reach the page.
  win.setIgnoreMouseEvents(true, { forward: true });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  void win.loadFile(path.join(import.meta.dirname, "notch.html"));
  return win;
}

/** What `osascript` says of the screens; empty when it fails, which reads as no notch. */
function probeNotch(): Promise<string> {
  return new Promise((resolve) => {
    execFile("osascript", NOTCH_PROBE, { timeout: 3000 }, (error, stdout) =>
      resolve(error ? "" : stdout.trim()),
    );
  });
}

/** The Notch window: made when the first state arrives, hidden when the state is null. */
export function registerDesktopNotch() {
  let win: BrowserWindow | null = null;
  let loaded = false;
  let latest: DesktopNotchState | null = null;
  // The window that set the state. A destroyed window runs no React cleanup, so hide here.
  let owner: WebContents | null = null;
  // The display the Notch is on, the last notch probe, and the edge the page was told about.
  let displayId: number | null = null;
  let probed = "";
  let edge: NotchEdge = { kind: process.platform === "win32" ? "windows" : "plain" };

  // Puts the window at the top center of the app window's display and tells the page its edge.
  const place = () => {
    if (win === null || win.isDestroyed()) return;
    const appWindow = desktop.mainWindow;
    const shown =
      appWindow !== null &&
      !appWindow.isDestroyed() &&
      appWindow.isVisible() &&
      !appWindow.isMinimized()
        ? screen.getDisplayMatching(appWindow.getBounds()).id
        : null;
    const displays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    const id = pickDisplayId(
      shown,
      displayId,
      displays.map((display) => display.id),
      primary.id,
    );
    const display = displays.find((each) => each.id === id) ?? primary;
    displayId = display.id;
    win.setBounds(topCenter(display.bounds, SIZE));
    const next = edgeFor(process.platform, probed, display.bounds);
    if (JSON.stringify(next) === JSON.stringify(edge)) return;
    edge = next;
    if (loaded) win.webContents.send("desktop.notch.edge", edge);
  };

  const reprobe = async () => {
    if (process.platform === "darwin") probed = await probeNotch();
    place();
  };

  if (process.platform !== "linux") {
    // The app window's display is followed once it stops moving, not on every step of a drag.
    let timer: NodeJS.Timeout | undefined;
    const follow = (appWindow: BrowserWindow) => {
      const moved = () => {
        if (appWindow !== desktop.mainWindow) return;
        clearTimeout(timer);
        timer = setTimeout(place, FOLLOW_DELAY_MS);
      };
      appWindow.on("move", moved);
      appWindow.on("restore", moved);
    };
    for (const each of BrowserWindow.getAllWindows()) follow(each);
    app.on("browser-window-created", (_event, created) => follow(created));
    const displaysChanged = () => void bestEffort("place the notch window", reprobe());
    screen.on("display-added", displaysChanged);
    screen.on("display-removed", displaysChanged);
    screen.on("display-metrics-changed", displaysChanged);
    void bestEffort("read the notch of the screens", reprobe());
  }

  // Closed, not hidden: a hidden window would keep "window-all-closed" from quitting the app.
  const hide = () => {
    latest = null;
    if (win !== null && !win.isDestroyed()) win.destroy();
    win = null;
  };

  handleIpc("desktop.notch.set", (event, raw) => {
    if (process.platform === "linux") return false;
    const state = parseNotchState(raw);
    const sender = event.sender;
    if (owner !== sender) {
      owner = sender;
      sender.once("destroyed", () => {
        if (owner !== sender) return;
        owner = null;
        hide();
      });
    }
    if (state === null) {
      hide();
      return raw === null;
    }
    latest = state;
    if (win === null || win.isDestroyed()) {
      const created = createNotchWindow();
      win = created;
      loaded = false;
      created.webContents.once("did-finish-load", () => {
        loaded = true;
        created.webContents.send("desktop.notch.edge", edge);
        created.webContents.send("desktop.notch.state", latest);
      });
      place();
    } else if (loaded) {
      win.webContents.send("desktop.notch.state", state);
    }
    win.showInactive();
    return true;
  });
}
