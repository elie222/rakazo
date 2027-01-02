import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeDesktopSandbox } from "./desktop-sandbox.js";
import type { DesktopX11Runner } from "./desktop-x11-screen.js";
import {
  actOnDesktopScreen,
  DESKTOP_SCREEN_DISPLAY_ENV,
  desktopScreenDisplay,
  observeDesktopScreen,
} from "./desktop-x11-screen.js";

describe("desktopScreenDisplay & describeDesktopSandbox", () => {
  const originalDisplay = process.env[DESKTOP_SCREEN_DISPLAY_ENV];

  afterEach(() => {
    if (originalDisplay === undefined) delete process.env[DESKTOP_SCREEN_DISPLAY_ENV];
    else process.env[DESKTOP_SCREEN_DISPLAY_ENV] = originalDisplay;
  });

  it("returns undefined and keeps graphical=false when RAKAZO_DESKTOP_SCREEN_DISPLAY is unset or blank", () => {
    expect(desktopScreenDisplay({})).toBeUndefined();
    expect(desktopScreenDisplay({ [DESKTOP_SCREEN_DISPLAY_ENV]: "   " })).toBeUndefined();
    delete process.env[DESKTOP_SCREEN_DISPLAY_ENV];
    expect(describeDesktopSandbox().capabilities.graphical).toBe(false);
  });

  it("trims RAKAZO_DESKTOP_SCREEN_DISPLAY and enables graphical=true when configured", () => {
    expect(desktopScreenDisplay({ [DESKTOP_SCREEN_DISPLAY_ENV]: " :0 " })).toBe(":0");
    process.env[DESKTOP_SCREEN_DISPLAY_ENV] = ":0";
    expect(describeDesktopSandbox().capabilities.graphical).toBe(true);
  });
});

describe("observeDesktopScreen", () => {
  it("captures via scrot, scales wide screenshots to 1280px, and scales cursor + active window", async () => {
    const rawPng = await sharp({
      create: {
        width: 2560,
        height: 1440,
        channels: 4,
        background: { r: 10, g: 20, b: 30, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    const calls: Array<{ display: string; file: string; args: string[] }> = [];
    const runner: DesktopX11Runner = {
      run: vi.fn(async (display, file, args) => {
        calls.push({ display, file, args });
        if (file === "scrot") {
          const outPath = args[args.length - 1]!;
          await writeFile(outPath, rawPng);
          return "";
        }
        if (file === "xdotool" && args[0] === "getmouselocation") {
          return "X=1280\nY=720\nSCREEN=0\nWINDOW=12345\n";
        }
        if (file === "xdotool" && args[0] === "getactivewindow") {
          return "12345\n";
        }
        if (file === "xdotool" && args[0] === "getwindowname") {
          return "Terminal\n";
        }
        return "";
      }),
      detached: vi.fn(async () => undefined),
    };

    const obs = await observeDesktopScreen(":0", runner);
    expect(obs.width).toBe(1280);
    expect(obs.height).toBe(720);
    expect(obs.mimeType).toBe("image/png");
    expect(obs.cursor).toEqual({ x: 640, y: 360 });
    expect(obs.activeWindow).toEqual({ id: "12345", title: "Terminal" });
    expect(calls[0]).toMatchObject({
      display: ":0",
      file: "scrot",
      args: ["-p", "-o", expect.any(String)],
    });
  });

  it("propagates a clear error when scrot fails", async () => {
    const runner: DesktopX11Runner = {
      run: vi.fn(async () => {
        throw new Error("scrot -o failed: Can't open X display :99");
      }),
      detached: vi.fn(async () => undefined),
    };
    await expect(observeDesktopScreen(":99", runner)).rejects.toThrow(/scrot/);
  });
});

describe("actOnDesktopScreen", () => {
  function makeRunner(geometry = "2560 1440\n") {
    const ran: Array<{ display: string; file: string; args: string[] }> = [];
    const launched: Array<{ display: string; file: string; args: string[] }> = [];
    const runner: DesktopX11Runner = {
      run: vi.fn(async (display, file, args) => {
        ran.push({ display, file, args });
        if (file === "xdotool" && args[0] === "getdisplaygeometry") return geometry;
        return "";
      }),
      detached: vi.fn(async (display, file, args) => {
        launched.push({ display, file, args });
      }),
    };
    return { runner, ran, launched };
  }

  it("scales pointer coordinates, normalizes keys safely, and passes clipboard text after --", async () => {
    const { runner, ran } = makeRunner("2560 1440\n");
    const completed = await actOnDesktopScreen(
      ":0",
      [
        { kind: "pointer", type: "click", button: "left", x: 640, y: 360 },
        { kind: "key", key: "enter", modifiers: ["ctrl", "shift"] },
        { kind: "key", key: "toString" },
        { kind: "clipboard", text: "--flag; rm -rf /" },
        { kind: "scroll", direction: "down", amount: 4, x: 100, y: 200 },
      ],
      tmpdir(),
      runner,
    );

    expect(completed).toBe(5);
    expect(ran.slice(1)).toEqual([
      { display: ":0", file: "xdotool", args: ["mousemove", "1280", "720", "click", "1"] },
      { display: ":0", file: "xdotool", args: ["key", "ctrl+shift+Return"] },
      { display: ":0", file: "xdotool", args: ["key", "toString"] },
      { display: ":0", file: "xdotool", args: ["type", "--delay", "12", "--", "--flag; rm -rf /"] },
      { display: ":0", file: "xdotool", args: ["mousemove", "200", "400"] },
      { display: ":0", file: "xdotool", args: ["click", "--repeat", "4", "--delay", "30", "5"] },
    ]);
  });

  it("enforces workspace containment for open and allows URLs", async () => {
    const home = path.join(tmpdir(), "rakazo-home-test");
    const { runner, launched } = makeRunner("1280 720\n");

    await actOnDesktopScreen(
      ":0",
      [
        { kind: "open", path: "notes.txt" },
        { kind: "open", path: "https://example.com" },
      ],
      home,
      runner,
    );

    expect(launched).toEqual([
      { display: ":0", file: "xdg-open", args: [path.join(home, "notes.txt")] },
      { display: ":0", file: "xdg-open", args: ["https://example.com"] },
    ]);

    await expect(
      actOnDesktopScreen(":0", [{ kind: "open", path: "../etc/passwd" }], home, runner),
    ).rejects.toThrow(/limited to this computer's workspace or a URL/);
  });

  it("launches chrome with an isolated profile and WM_CLASS", async () => {
    const { runner, launched } = makeRunner("1280 720\n");
    await actOnDesktopScreen(
      ":0",
      [{ kind: "launch", application: "chrome", uri: "https://example.com" }],
      tmpdir(),
      runner,
    );
    expect(launched[0]).toMatchObject({
      display: ":0",
      file: "google-chrome",
      args: expect.arrayContaining(["--class=rakazo-chrome", "https://example.com"]),
    });
  });
});
