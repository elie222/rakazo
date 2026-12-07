import { execFile } from "node:child_process";
import path from "node:path";
import type { DesktopNotchAvatar, DesktopNotchEdge, DesktopNotchState } from "@rakazo/contracts";
import { isBotAvatarValue } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import type { WebContents } from "electron";
import { app, BrowserWindow, screen } from "electron";
import { desktop } from "../desktop-state.js";
import { handleIpc } from "../ipc/ipc.js";
import { edgeFor, NOTCH_PROBE, pickDisplayId, topCenter } from "./notch-geometry.js";

// Room for the open list, its ears and its shadow; the shape is drawn inside it.
const SIZE = { width: 520, height: 480 };
const FOLLOW_DELAY_MS = 150;
// A Space switch remounts the page's shell, which says null before the next Space says its state.
const HIDE_DELAY_MS = 2000;
const MAX_ROWS = 8;
const MAX_MEMBERS = 3;
const MAX_TEXT = 200;
// A photo arrives as a thumbnail of a few KB; this keeps a malformed one from filling the page.
const MAX_AVATAR_COLOR = 40_000;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 9999;
/** A string cut to `MAX_TEXT`: a long name or line is shortened, it does not hide the Notch. */
const clip = (value: unknown): string | null =>
  typeof value === "string" ? value.slice(0, MAX_TEXT) : null;
const isId = (value: unknown): value is string =>
  typeof value === "string" && /^[\w-]{1,100}$/.test(value);
const isDate = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));

function parseAvatar(value: unknown): DesktopNotchAvatar | null {
  const { id: rawId, color, avatarSet, pose } = (value ?? {}) as Record<string, unknown>;
  const id = clip(rawId);
  if (id === null || typeof color !== "string" || color.length > MAX_AVATAR_COLOR) return null;
  // A bot's own avatar value, or empty while its photo's thumbnail is not ready.
  if (color !== "" && !isBotAvatarValue(color)) return null;
  if (avatarSet !== undefined && avatarSet !== "organic" && avatarSet !== "rakazo") return null;
  if (typeof pose !== "string" || !/^[a-z]{1,16}$/.test(pose)) return null;
  return { id, color, pose, ...(avatarSet && { avatarSet }) };
}

/** The page is not trusted: keep only what the Notch draws, or nothing when it is malformed. */
export function parseNotchState(value: unknown): DesktopNotchState | null {
  const { count, waiting, rows, more, locale, alert } = (value ?? {}) as Record<string, unknown>;
  if (!isCount(count) || !isCount(waiting) || !Array.isArray(rows)) return null;
  if (more !== undefined && !isCount(more)) return null;
  if (locale !== undefined && (typeof locale !== "string" || locale.length > 35)) return null;
  const alertKey = alert === undefined ? undefined : clip(alert);
  if (alertKey === null) return null;
  const parsed: DesktopNotchState["rows"] = [];
  for (const row of rows.slice(0, MAX_ROWS)) {
    const fields = (row ?? {}) as Record<string, unknown>;
    const { spaceId, status, avatar, members, since } = fields;
    const chatKey = clip(fields.chatKey);
    const title = clip(fields.title);
    const line = clip(fields.line);
    const spaceName = fields.spaceName === undefined ? undefined : clip(fields.spaceName);
    const prompt = fields.prompt === undefined ? undefined : clip(fields.prompt);
    if (chatKey === null || title === null || line === null || !isId(spaceId)) return null;
    if (status !== "working" && status !== "waiting") return null;
    if (spaceName === null || prompt === null) return null;
    if (since !== undefined && !isDate(since)) return null;
    const lead = parseAvatar(avatar);
    if (lead === null) return null;
    let group: DesktopNotchAvatar[] | undefined;
    if (members !== undefined) {
      if (!Array.isArray(members)) return null;
      group = [];
      for (const member of members.slice(0, MAX_MEMBERS)) {
        const each = parseAvatar(member);
        if (each === null) return null;
        group.push(each);
      }
    }
    parsed.push({
      chatKey,
      spaceId,
      title,
      line,
      status,
      avatar: lead,
      ...(spaceName !== undefined && { spaceName }),
      ...(group && { members: group }),
      ...(prompt !== undefined && { prompt }),
      ...(since !== undefined && { since }),
    });
  }
  return {
    count,
    waiting,
    rows: parsed,
    ...(more !== undefined && { more }),
    ...(locale !== undefined && { locale }),
    ...(alertKey !== undefined && { alert: alertKey }),
  };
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
  // A crashed Notch page cannot give the clicks back: close it, and the next state makes a new one.
  win.webContents.once("render-process-gone", () => {
    if (!win.isDestroyed()) win.destroy();
  });
  void win.loadFile(path.join(import.meta.dirname, "notch.html"));
  desktop.notchWindow = win;
  return win;
}

/** What `osascript` says of the screens. */
function probeNotch(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("osascript", NOTCH_PROBE, { timeout: 3000 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout.trim()),
    );
  });
}

/** The Notch window: made when the first state arrives, hidden when the state is null. */
export function registerDesktopNotch(reveal: () => void) {
  let win: BrowserWindow | null = null;
  let loaded = false;
  let latest: DesktopNotchState | null = null;
  // The window that set the state. A window that is destroyed, navigates to another document (a
  // sign-out) or loses its renderer runs no React cleanup, so hide here.
  let owner: WebContents | null = null;
  let disown: (() => void) | null = null;
  // The display the Notch is on, the last notch probe, and the edge the page was told about.
  let displayId: number | null = null;
  let probed = "";
  let edge: DesktopNotchEdge = { kind: process.platform === "win32" ? "windows" : "plain" };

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

  // A probe that fails is logged by its caller and reads as no notch.
  const reprobe = async () => {
    try {
      // The last probe stands until this one answers, so a new window keeps its notch shape.
      if (process.platform === "darwin")
        probed = await probeNotch().catch((error: unknown) => {
          probed = "";
          throw error;
        });
    } finally {
      place();
    }
  };

  // Followed only while a Notch window exists: the app window's display is read again once it
  // stops moving (not on every step of a drag) and when the screens change.
  let unfollow: (() => void) | null = null;
  const follow = () => {
    if (unfollow !== null || process.platform === "linux") return;
    const stops: Array<() => void> = [];
    let timer: NodeJS.Timeout | undefined;
    const watch = (appWindow: BrowserWindow) => {
      const moved = () => {
        if (appWindow !== desktop.mainWindow) return;
        clearTimeout(timer);
        timer = setTimeout(place, FOLLOW_DELAY_MS);
      };
      appWindow.on("move", moved);
      appWindow.on("restore", moved);
      stops.push(() => {
        appWindow.off("move", moved);
        appWindow.off("restore", moved);
      });
    };
    for (const each of BrowserWindow.getAllWindows()) watch(each);
    const created = (_event: unknown, window: BrowserWindow) => watch(window);
    app.on("browser-window-created", created);
    const displaysChanged = () => void bestEffort("place the notch window", reprobe());
    screen.on("display-added", displaysChanged);
    screen.on("display-removed", displaysChanged);
    screen.on("display-metrics-changed", displaysChanged);
    unfollow = () => {
      clearTimeout(timer);
      for (const stop of stops) stop();
      app.off("browser-window-created", created);
      screen.off("display-added", displaysChanged);
      screen.off("display-removed", displaysChanged);
      screen.off("display-metrics-changed", displaysChanged);
      unfollow = null;
    };
    void bestEffort("read the notch of the screens", reprobe());
  };

  // Closed, not hidden: a hidden window would keep "window-all-closed" from quitting the app.
  const close = () => {
    unfollow?.();
    if (win !== null && !win.isDestroyed()) win.destroy();
    win = null;
    desktop.notchWindow = null;
  };
  let hiding: NodeJS.Timeout | undefined;
  const hide = () => {
    clearTimeout(hiding);
    latest = null;
    close();
  };
  // The app window that feeds the Notch is closed: on macOS it is only hidden for a while (a warm
  // window), so the Notch keeps the states that still arrive and shows the latest when it is back.
  let away = false;

  const present = (state: DesktopNotchState) => {
    if (win === null || win.isDestroyed()) {
      const created = createNotchWindow();
      win = created;
      loaded = false;
      follow();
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
  };

  // Only the shape takes the pointer; the rest of the window lets clicks through.
  handleIpc("desktop.notch.pointer", (_event, inside) => {
    if (win !== null && !win.isDestroyed())
      win.setIgnoreMouseEvents(inside !== true, { forward: true });
  });

  // A click on a chat: the app window that feeds the Notch opens it and comes forward.
  handleIpc("desktop.notch.open", (_event, chat) => {
    const { spaceId, chatKey } = (chat ?? {}) as Record<string, unknown>;
    if (
      !isId(spaceId) ||
      typeof chatKey !== "string" ||
      !/^(bot|group):[\w-]{1,100}$/.test(chatKey)
    )
      return;
    if (owner === null || owner.isDestroyed()) return;
    owner.send("desktop.notch.openChat", { spaceId, chatKey });
    reveal();
  });

  handleIpc("desktop.notch.set", (event, raw) => {
    if (process.platform === "linux") return false;
    const state = parseNotchState(raw);
    const sender = event.sender;
    if (owner !== sender) {
      disown?.();
      owner = sender;
      // Not "did-navigate-in-page": the app's own routing must keep the Notch.
      const gone = () => hide();
      const destroyed = () => {
        disown?.();
        owner = null;
        hide();
      };
      sender.on("did-navigate", gone);
      sender.on("render-process-gone", gone);
      sender.once("destroyed", destroyed);
      const appWindow = BrowserWindow.fromWebContents(sender);
      const closed = () => {
        away = true;
        close();
      };
      const shown = () => {
        away = false;
        if (latest === null) return;
        // The alert was for then: the window back shows the rows, it does not alert again.
        const { alert: _alert, ...rows } = latest;
        latest = rows;
        present(latest);
      };
      away = appWindow?.isVisible() === false;
      appWindow?.on("close", closed);
      appWindow?.on("show", shown);
      disown = () => {
        sender.off("did-navigate", gone);
        sender.off("render-process-gone", gone);
        sender.off("destroyed", destroyed);
        appWindow?.off("close", closed);
        appWindow?.off("show", shown);
        disown = null;
      };
    }
    if (state === null) {
      clearTimeout(hiding);
      if (raw !== null) hide();
      else hiding = setTimeout(hide, HIDE_DELAY_MS);
      return raw === null;
    }
    clearTimeout(hiding);
    latest = state;
    if (!away) present(state);
    return true;
  });
}
