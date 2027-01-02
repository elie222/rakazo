import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APP_WINDOW_MIN_HEIGHT,
  APP_WINDOW_MIN_WIDTH,
  appWindowBackground,
  attachMacosTrafficLightSync,
  attachWindowReveal,
  browserWindowOptions,
  DEFAULT_WARM_WINDOW_TTL_MS,
  developmentIconFile,
  macosTrafficLightPosition,
  parseSavedBackground,
  parseSavedWindowBounds,
  restorableWindowBounds,
  serverSavedBackground,
  setupWindowOptions,
  WINDOW_REVEAL_FALLBACK_MS,
  warmWindowTtlMs,
} from "./window-options.js";

const laptop = { width: 1440, height: 875 };

describe("desktop window chrome", () => {
  it("uses native traffic lights and disables auto-hide cursor on macOS", () => {
    const opts = browserWindowOptions("darwin", laptop);
    expect(opts.frame).toBe(true);
    expect(opts.titleBarStyle).toBe("hiddenInset");
    expect(opts.trafficLightPosition).toEqual({ x: 16, y: 19 });
    expect(opts.disableAutoHideCursor).toBe(true);
  });

  it("centers macOS traffic lights vertically across zoom levels", () => {
    expect(macosTrafficLightPosition(1)).toEqual({ x: 16, y: 19 });
    expect(macosTrafficLightPosition(1.5)).toEqual({ x: 16, y: 32 });
    expect(macosTrafficLightPosition(0.5)).toEqual({ x: 16, y: 8 });
  });

  it("moves macOS traffic lights to the zoom a page loads with", () => {
    const webContents = Object.assign(new EventEmitter(), { getZoomFactor: () => 1.5 });
    const win = Object.assign(new EventEmitter(), {
      webContents,
      isDestroyed: () => false,
      isFullScreen: () => false,
      setWindowButtonPosition: vi.fn(),
    });
    attachMacosTrafficLightSync(win);
    webContents.emit("did-finish-load");
    expect(win.setWindowButtonPosition).toHaveBeenCalledExactlyOnceWith({ x: 16, y: 32 });
  });

  it.each(["win32", "linux"] as const)(
    "uses the native frame in the app and setup windows on %s",
    (platform) => {
      for (const opts of [
        browserWindowOptions(platform, laptop),
        setupWindowOptions(platform, laptop),
      ]) {
        expect(opts.frame).toBe(true);
        expect(opts.titleBarStyle).toBeUndefined();
        expect(opts.trafficLightPosition).toBeUndefined();
      }
    },
  );
});

describe("app window size", () => {
  it("starts at or above its minimum on compact work areas", () => {
    for (const area of [
      { width: 480, height: 540 },
      { width: 300, height: 400 },
    ]) {
      const opts = browserWindowOptions("win32", area);
      expect(opts.width).toBeGreaterThanOrEqual(opts.minWidth);
      expect(opts.height).toBeGreaterThanOrEqual(opts.minHeight);
      expect(opts.width).toBeLessThanOrEqual(area.width);
      expect(opts.height).toBeLessThanOrEqual(area.height);
    }
  });

  it("opens smaller than a laptop screen so it reads as a window, not full screen", () => {
    const opts = browserWindowOptions("darwin", laptop);
    expect(opts.width).toBeLessThan(laptop.width);
    expect(opts.height).toBeLessThan(laptop.height);
  });

  it("fits inside a small scaled screen", () => {
    const small = { width: 1280, height: 672 };
    for (const opts of [browserWindowOptions("win32", small), setupWindowOptions("win32", small)]) {
      expect(opts.width).toBeLessThanOrEqual(small.width);
      expect(opts.height).toBeLessThanOrEqual(small.height);
    }
    const setup = setupWindowOptions("win32", small);
    expect(setup.minHeight).toBeLessThanOrEqual(setup.height);
  });

  it("cannot be resized below the phone layout, and never past a small screen", () => {
    const opts = browserWindowOptions("darwin", laptop);
    expect(opts.minWidth).toBe(APP_WINDOW_MIN_WIDTH);
    expect(opts.minHeight).toBe(APP_WINDOW_MIN_HEIGHT);
    expect(opts.minWidth).toBeLessThanOrEqual(opts.width);
    expect(opts.minHeight).toBeLessThanOrEqual(opts.height);
    const tiny = browserWindowOptions("darwin", { width: 300, height: 400 });
    expect(tiny.minWidth).toBe(300);
    expect(tiny.minHeight).toBe(400);
  });

  it("caps its size on large displays", () => {
    expect(browserWindowOptions("darwin", { width: 3840, height: 2160 })).toMatchObject({
      width: 1280,
      height: 840,
    });
  });
});

describe("setup window chrome", () => {
  it("matches the app window chrome so first run looks like the product", () => {
    for (const platform of ["darwin", "win32", "linux"] as const) {
      const setup = setupWindowOptions(platform, laptop);
      const app = browserWindowOptions(platform, laptop);
      expect(setup.frame).toBe(app.frame);
      expect(setup.titleBarStyle).toBe(app.titleBarStyle);
    }
  });

  it("opens smaller than the app window and stays usable when resized down", () => {
    const setup = setupWindowOptions("win32", laptop);
    expect(setup.width).toBeLessThan(browserWindowOptions("win32", laptop).width);
    expect(setup.minWidth).toBeLessThanOrEqual(setup.width);
    expect(setup.minHeight).toBeLessThanOrEqual(setup.height);
  });
});

describe("warm window lifetime", () => {
  it("accepts finite timer delays within Node's supported range", () => {
    expect(warmWindowTtlMs("0")).toBe(0);
    expect(warmWindowTtlMs("900000")).toBe(900_000);
    expect(warmWindowTtlMs("2147483647")).toBe(2_147_483_647);
  });

  it.each([undefined, "", " ", "nope", "-1", "Infinity", "2147483648"])(
    "uses the default for an invalid value (%s)",
    (value) => {
      expect(warmWindowTtlMs(value)).toBe(DEFAULT_WARM_WINDOW_TTL_MS);
    },
  );
});

describe("development icon", () => {
  it("uses the squircle asset on macOS because the dock draws the file unmasked", () => {
    expect(developmentIconFile("darwin")).toBe("icon-macos.png");
  });

  it("keeps the full-bleed icon elsewhere", () => {
    for (const platform of ["win32", "linux"] as const) {
      expect(developmentIconFile(platform)).toBe("icon.png");
    }
  });
});

describe("window background", () => {
  it("matches the web background token for the system appearance so the app does not flash", async () => {
    const { webDarkTokens, webLightTokens } = await import("@rakazo/ui-tokens");
    expect(appWindowBackground(null, true)).toBe(webDarkTokens.background);
    expect(appWindowBackground(null, false)).toBe(webLightTokens.background);
  });

  it("opens in the background the page last painted while the system appearance is unchanged", () => {
    const saved = parseSavedBackground(
      JSON.stringify({ color: "#0A0A0A", systemUsesDarkColors: false }),
    );
    expect(appWindowBackground(saved, false)).toBe("#0A0A0A");
  });

  it("follows the system once it switches, when the page was following it", () => {
    const saved = parseSavedBackground(
      JSON.stringify({ color: "#0A0A0A", systemUsesDarkColors: true }),
    );
    expect(appWindowBackground(saved, false)).toBe(appWindowBackground(null, false));
  });

  it("keeps an appearance picked in settings after the system switches", () => {
    const saved = parseSavedBackground(
      JSON.stringify({ color: "#0A0A0A", systemUsesDarkColors: false }),
    );
    expect(appWindowBackground(saved, true)).toBe("#0A0A0A");
  });

  it("ignores a saved background when switching to a different server origin", () => {
    const saved = parseSavedBackground(
      JSON.stringify({
        color: "#0A0A0A",
        systemUsesDarkColors: false,
        origin: "https://dark.example.com",
      }),
    );
    expect(serverSavedBackground(saved, "https://dark.example.com")).toEqual(saved);
    expect(serverSavedBackground(saved, "https://other.example.com")).toBeNull();
  });

  it("ignores a saved background that is not a color", () => {
    expect(
      parseSavedBackground(JSON.stringify({ color: "oklch(0.2 0 0)", systemUsesDarkColors: true })),
    ).toBeNull();
    expect(parseSavedBackground("#0A0A0A")).toBeNull();
  });

  it("keeps the always-dark setup page on the dark background", async () => {
    const { webDarkTokens } = await import("@rakazo/ui-tokens");
    for (const platform of ["darwin", "win32", "linux"] as const) {
      expect(setupWindowOptions(platform, laptop).backgroundColor).toBe(webDarkTokens.background);
    }
  });
});

describe("saved window bounds", () => {
  const saved = { x: 100, y: 50, width: 1000, height: 700, maximized: true, fullScreen: false };
  const primary = { x: 0, y: 25, width: 1440, height: 850 };
  const external = { x: 1440, y: 0, width: 1920, height: 1080 };

  it("reads back what was written", () => {
    expect(parseSavedWindowBounds(JSON.stringify(saved))).toEqual(saved);
  });

  it.each([
    "",
    "{",
    "null",
    '{"x":1,"y":2,"width":0,"height":5}',
    '{"x":"1","y":2,"width":3,"height":4}',
  ])("ignores an unusable file (%s)", (text) => {
    expect(parseSavedWindowBounds(text)).toBeNull();
  });

  it("restores a window that is on a connected display, even across two", () => {
    expect(restorableWindowBounds(saved, [primary])).toBe(saved);
    const spanning = { ...saved, x: 1000 };
    expect(restorableWindowBounds(spanning, [primary, external])).toBe(spanning);
  });

  it("falls back to the default when the display it was on is gone", () => {
    const onExternal = { ...saved, x: 2000 };
    expect(restorableWindowBounds(onExternal, [primary])).toBeNull();
    expect(restorableWindowBounds({ ...saved, x: 1100 }, [primary])).toBeNull();
  });
});

describe("window reveal", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeWindow() {
    const emitter = new EventEmitter();
    let visible = false;
    const setBackgroundThrottling = vi.fn();
    const show = vi.fn(() => {
      visible = true;
      emitter.emit("show");
    });
    const maximize = vi.fn();
    return {
      emitter,
      setBackgroundThrottling,
      show,
      maximize,
      win: {
        isDestroyed: () => false,
        isVisible: () => visible,
        show,
        maximize,
        once: (event: "ready-to-show" | "show" | "closed", listener: () => void) =>
          emitter.once(event, listener),
        webContents: { setBackgroundThrottling },
      },
    };
  }

  it("reveals on ready-to-show, restores background throttling, and maximizes once shown", () => {
    const { emitter, setBackgroundThrottling, show, maximize, win } = makeWindow();
    const onReadyToShow = vi.fn();
    attachWindowReveal(win, { hidden: false, maximized: true, onReadyToShow });

    emitter.emit("ready-to-show");

    expect(onReadyToShow).toHaveBeenCalledTimes(1);
    expect(setBackgroundThrottling).toHaveBeenCalledWith(true);
    expect(show).toHaveBeenCalledTimes(1);
    expect(maximize).toHaveBeenCalledTimes(1);
  });

  it("reveals after the fallback deadline when ready-to-show is delayed", () => {
    vi.useFakeTimers();
    const { setBackgroundThrottling, show, win } = makeWindow();
    attachWindowReveal(win, { hidden: false, maximized: false });

    vi.advanceTimersByTime(WINDOW_REVEAL_FALLBACK_MS);

    expect(setBackgroundThrottling).toHaveBeenCalledWith(true);
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("keeps hidden-launch windows hidden while still restoring throttling", () => {
    const { emitter, setBackgroundThrottling, show, win } = makeWindow();
    attachWindowReveal(win, { hidden: true, maximized: false });

    emitter.emit("ready-to-show");

    expect(setBackgroundThrottling).toHaveBeenCalledWith(true);
    expect(show).not.toHaveBeenCalled();
  });
});
