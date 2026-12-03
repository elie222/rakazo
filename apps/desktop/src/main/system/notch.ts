import path from "node:path";
import type { DesktopNotchState } from "@rakazo/contracts";
import type { WebContents } from "electron";
import { BrowserWindow, screen } from "electron";
import { handleIpc } from "../ipc/ipc.js";

const WIDTH = 320;
const HEIGHT = 260;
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
  const { x, y, width } = screen.getPrimaryDisplay().bounds;
  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    x: x + Math.round((width - WIDTH) / 2),
    y,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    ...(isMac ? { type: "panel" } : {}),
    webPreferences: {
      preload: path.join(import.meta.dirname, "notch-preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  win.setAlwaysOnTop(true, isMac ? "status" : "screen-saver");
  win.setIgnoreMouseEvents(true);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  void win.loadFile(path.join(import.meta.dirname, "notch.html"));
  return win;
}

/** The Notch window: made when the first state arrives, hidden when the state is null. */
export function registerDesktopNotch() {
  let win: BrowserWindow | null = null;
  let loaded = false;
  let latest: DesktopNotchState | null = null;
  // The window that set the state. A destroyed window runs no React cleanup, so hide here.
  let owner: WebContents | null = null;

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
        created.webContents.send("desktop.notch.state", latest);
      });
    } else if (loaded) {
      win.webContents.send("desktop.notch.state", state);
    }
    win.showInactive();
    return true;
  });
}
