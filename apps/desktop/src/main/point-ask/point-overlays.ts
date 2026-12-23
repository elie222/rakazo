import path from "node:path";
import { pathToFileURL } from "node:url";
import { bestEffort } from "@rakazo/logging";
import type { BrowserWindow, WebContents } from "electron";
import type { IpcCaller } from "../ipc/ipc.js";
import type { LinuxPlacer } from "./linux-placer.js";
import { floatingWindow } from "./point-ask-window.js";
import type { Point, PointDisplay, Rect } from "./point-geometry.js";
import { overlayInPlace, sameFrame } from "./point-geometry.js";

type OverlayKey = "Escape" | "Tab" | "ShiftTab" | "Enter" | "Type";

export interface PointOverlayBridge {
  pointer: (x: number, y: number, add?: boolean) => Promise<void>;
  region: (x: number, y: number, width: number, height: number, add: boolean) => Promise<void>;
  key: (key: OverlayKey, text?: string) => Promise<void>;
}

export type OverlayFrame = {
  bot: { name: string; color: string } | null;
  hover:
    | { kind: "target"; rect: Rect; app: string; label: string; icon?: string }
    | { kind: "refused"; rect?: Rect; message: string }
    | null;
  picks: { rect: Rect; app: string; label: string; icon?: string }[];
  below: boolean;
  notice: string | null;
  cursor: Point | null;
  held: boolean;
  idle?: boolean;
};

const overlays = new Map<WebContents, string>();

function registerPointOverlay(contents: WebContents, url: string): () => void {
  overlays.set(contents, url);
  return () => overlays.delete(contents);
}

export function fromPointOverlay(event: IpcCaller): boolean {
  const url = overlays.get(event.sender);
  return (
    url !== undefined &&
    !event.sender.isDestroyed() &&
    event.senderFrame !== null &&
    event.senderFrame === event.sender.mainFrame &&
    event.senderFrame.url === url
  );
}

type Overlay = {
  win: BrowserWindow;
  display: PointDisplay;
  title: string;
  loaded: boolean;
  placing: Promise<boolean> | null;
  placed: boolean;
  unregister: () => void;
};

const IDLE_FRAME: OverlayFrame = {
  bot: null,
  hover: null,
  picks: [],
  below: false,
  notice: null,
  cursor: null,
  held: false,
  idle: true,
};

function sameDisplay(a: PointDisplay, b: PointDisplay) {
  return a.id === b.id && a.scaleFactor === b.scaleFactor && sameFrame(a.bounds, b.bounds, 0);
}

export function createPointOverlays(deps: {
  onGone: () => void;
  onReady: () => void;
  placer: LinuxPlacer | null;
}) {
  const pool = new Map<number, Overlay>();
  let opened = 0;
  let active = false;
  let shown = false;
  let focusId: number | null = null;
  let at: Promise<unknown> = Promise.resolve(null);

  function cursor() {
    return deps.placer?.cursor() ?? Promise.resolve(null);
  }
  function place(overlay: Overlay, focus: boolean, at: Promise<unknown>) {
    const { placer } = deps;
    if (!placer || overlay.win.isDestroyed()) return;
    const { bounds } = overlay.display;
    const placing = placer.place(
      overlay.title,
      { kind: "overlay", rect: bounds, display: bounds, focus },
      at,
    );
    overlay.placing = placing;
    void bestEffort(
      "point.overlay.place",
      placing.then((placed) => {
        if (overlay.placing === placing) overlay.placed = placed;
      }),
    );
  }
  function conceal(overlay: Overlay) {
    overlay.placing = null;
    overlay.placed = false;
    overlay.win.hide();
  }
  function warp(at: Promise<unknown>) {
    if (deps.placer) void bestEffort("point.overlay.warp", deps.placer.warp(at));
  }
  const html = path.join(import.meta.dirname, "point-overlay.html");
  const url = pathToFileURL(html).href;

  function live() {
    return active ? [...pool.values()].filter(({ win }) => !win.isDestroyed()) : [];
  }

  function drop(overlay: Overlay) {
    if (pool.get(overlay.display.id) === overlay) pool.delete(overlay.display.id);
    overlay.unregister();
    if (!overlay.win.isDestroyed()) overlay.win.destroy();
  }

  function reveal() {
    if (!active || shown || [...pool.values()].some((overlay) => !overlay.loaded)) return;
    shown = true;
    deps.onReady();
    for (const overlay of pool.values()) {
      overlay.win.setBounds(overlay.display.bounds);
      overlay.win.showInactive();
      place(overlay, overlay.display.id === focusId, at);
    }
    if (focusId !== null) pool.get(focusId)?.win.focus();
    warp(at);
  }

  function create(display: PointDisplay) {
    const { bounds } = display;
    const title = `Rakazo Point ${++opened}.${display.id}`;
    const win = floatingWindow(
      {
        ...bounds,
        title,
        hasShadow: false,
        movable: false,
        enableLargerThanScreen: true,
        webPreferences: { spellcheck: false },
      },
      "point-overlay-preload.cjs",
      "pop-up-menu",
    );
    const contents = win.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event) => event.preventDefault());
    const unregister = registerPointOverlay(contents, url);
    const overlay: Overlay = {
      win,
      display,
      title,
      loaded: false,
      placing: null,
      placed: false,
      unregister,
    };
    pool.set(display.id, overlay);
    win.once("closed", () => {
      unregister();
      if (pool.get(display.id) !== overlay) return;
      pool.delete(display.id);
      if (active) deps.onGone();
    });
    win.once("ready-to-show", () => {
      if (win.isDestroyed()) return;
      overlay.loaded = true;
      reveal();
    });
    void win.loadURL(url).catch(() => {
      if (!win.isDestroyed()) win.destroy();
    });
  }

  function prepare(displays: readonly PointDisplay[]) {
    for (const overlay of [...pool.values()])
      if (!displays.some((display) => sameDisplay(display, overlay.display))) drop(overlay);
    for (const display of displays) if (!pool.has(display.id)) create(display);
  }

  function open(displays: readonly PointDisplay[], focusDisplayId: number | null, passive = false) {
    close();
    prepare(displays);
    at = cursor();
    focusId = passive ? null : focusDisplayId;
    active = true;
    for (const { win } of pool.values()) {
      win.setIgnoreMouseEvents(passive);
      win.setFocusable(!passive);
    }
    reveal();
  }

  function close() {
    const wasActive = active;
    active = false;
    shown = false;
    if (!wasActive) return;
    for (const overlay of pool.values()) {
      if (overlay.win.isDestroyed()) continue;
      overlay.win.webContents.send("desktop.pointOverlay.frame", IDLE_FRAME);
      conceal(overlay);
    }
  }

  return {
    prepare(displays: readonly PointDisplay[]) {
      if (!active) prepare(displays);
    },
    open,
    close,
    dispose() {
      close();
      for (const overlay of [...pool.values()]) drop(overlay);
    },
    displayOf(contents: WebContents): PointDisplay | null {
      for (const overlay of live())
        if (overlay.win.webContents === contents) {
          const actual = overlay.win.getContentBounds();
          const placed = deps.placer ? overlay.placed : null;
          return overlayInPlace(actual, overlay.display.bounds, placed) ? overlay.display : null;
        }
      return null;
    },
    render(frames: (display: PointDisplay) => OverlayFrame) {
      for (const overlay of live())
        overlay.win.webContents.send("desktop.pointOverlay.frame", frames(overlay.display));
    },
    hold() {
      for (const { win } of live()) {
        win.setIgnoreMouseEvents(true);
        win.setFocusable(false);
      }
    },
    focusOn(displayId: number) {
      const overlay = active ? pool.get(displayId) : undefined;
      if (!overlay || overlay.win.isDestroyed() || overlay.win.isFocused()) return;
      const at = cursor();
      overlay.win.focus();
      place(overlay, true, at);
    },
    hide() {
      const shown = live().filter(({ win }) => win.isVisible());
      const focused = shown.find(({ win }) => win.isFocused());
      const at = cursor();
      for (const overlay of shown) conceal(overlay);
      return () => {
        for (const overlay of shown) {
          if (overlay.win.isDestroyed() || !active) continue;
          overlay.win.showInactive();
          place(overlay, overlay === focused, at);
        }
        if (focused && !focused.win.isDestroyed() && active) focused.win.focus();
        warp(at);
      };
    },
  };
}

export type PointOverlays = ReturnType<typeof createPointOverlays>;
