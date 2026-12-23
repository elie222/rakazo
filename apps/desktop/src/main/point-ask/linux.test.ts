import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hyprctl,
  hyprlandWindows,
  linuxDesktop,
  parseStackingList,
  parseXprop,
  parseXwininfo,
  SWAY_RUN,
  SWAY_TREE,
  swayMessage,
  swaymsg,
  swayReader,
  swayWindows,
  topmostAt,
  x11Stack,
} from "./linux.js";
import {
  checkHyprctlBatch,
  createLinuxPlacer,
  findHyprlandWindow,
  findSwayWindow,
  focusedWindow,
  fromLayout,
  HYPRLAND_RULE,
  hyprlandCommands,
  hyprlandWarp,
  refocusCommand,
  SWAY_RULE,
  swayCommand,
  toLayout,
} from "./linux-placer.js";
import { overlayInPlace } from "./point-geometry.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function serve(name: string, answer: (request: Buffer, socket: net.Socket) => void) {
  const dir = mkdtempSync(path.join(tmpdir(), "rk-ipc-"));
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  const server = net.createServer((socket) => socket.on("data", (chunk) => answer(chunk, socket)));
  await new Promise<void>((resolve) => server.listen(path.join(dir, name), resolve));
  cleanups.push(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

describe("compositor sockets", () => {
  const signal = () => AbortSignal.timeout(2_000);

  it("asks Hyprland over its request socket and reads until it hangs up", async () => {
    const dir = await serve("hypr/sig/.socket.sock", (request, socket) => {
      socket.write(`[{"asked":"${request}"`);
      socket.end("}]");
    });
    const env = { XDG_RUNTIME_DIR: dir, HYPRLAND_INSTANCE_SIGNATURE: "sig" };
    expect(await hyprctl("j/clients", signal(), env)).toBe('[{"asked":"j/clients"}]');
    await expect(hyprctl("j/clients", AbortSignal.abort(), env)).rejects.toThrow();
  });

  it("frames a Sway request, reads a reply split across chunks and fails a refused command", async () => {
    const dir = await serve("sway.sock", (request, socket) => {
      swayReader((type, payload) => {
        const reply = swayMessage(
          type,
          type === SWAY_TREE ? '{"id":1}' : JSON.stringify([{ success: payload === "ok" }]),
        );
        socket.write(reply.subarray(0, 9));
        socket.write(reply.subarray(9));
      })(request);
    });
    const env = { SWAYSOCK: path.join(dir, "sway.sock") };
    expect(await swaymsg(SWAY_TREE, "", signal(), env)).toEqual({ id: 1 });
    expect(await swaymsg(SWAY_RUN, "ok", signal(), env)).toEqual([{ success: true }]);
    await expect(swaymsg(SWAY_RUN, "bogus", signal(), env)).rejects.toThrow(/sway refused/);
  });
});

const client = (pid: number, extra: object = {}) => ({
  pid,
  class: "app",
  title: "",
  at: [0, 0],
  size: [500, 500],
  workspace: { id: 1 },
  ...extra,
});
const shown = [{ activeWorkspace: { id: 1 } }];

describe("Linux window stacks", () => {
  it.each([
    [{ HYPRLAND_INSTANCE_SIGNATURE: "x", WAYLAND_DISPLAY: "wayland-1" }, "hyprland"],
    [{ SWAYSOCK: "/run/sway", WAYLAND_DISPLAY: "wayland-1" }, "sway"],
    [{ XDG_SESSION_TYPE: "wayland" }, "wayland"],
    [{ DISPLAY: ":0" }, "x11"],
  ])("tells the compositor from the environment %#", (env, desktop) => {
    expect(linuxDesktop(env)).toBe(desktop);
  });

  it("on Hyprland, reads only shown workspaces and puts a float over a tile", () => {
    const windows = hyprlandWindows(
      [
        client(10),
        client(11, { at: [100, 100], size: [200, 200], floating: true }),
        client(12, { workspace: { id: 2 } }),
        client(13, { hidden: true }),
      ],
      shown,
    );
    expect(windows.map((window) => window.pid)).toEqual([10, 11]);
    expect(topmostAt(windows, { x: 150, y: 150 }, new Set())?.window.pid).toBe(11);
    expect(topmostAt(windows, { x: 150, y: 150 }, new Set([11]))?.window.pid).toBe(10);
  });

  it.each([
    ["two overlapping tiles", [client(20), client(21, { at: [100, 0] })]],
    [
      "two floats, whatever their focus history",
      [0, 1].map((i) => client(20 + i, { floating: true, focusHistoryID: i })),
    ],
  ])("calls %s ambiguous rather than guessing", (_name, clients) => {
    const stack = hyprlandWindows(clients, shown);
    expect(topmostAt(stack, { x: 200, y: 10 }, new Set())?.ambiguous).toBe(true);
  });

  it("on Hyprland, puts a dialog that is allowed over a maximized window on top of it", () => {
    const dialog = { at: [606, 295], size: [324, 275], floating: true };
    const stack = hyprlandWindows(
      [
        client(10, { size: [1536, 864], fullscreen: 1 }),
        client(11, { ...dialog, allowedOverFullscreen: true }),
        client(12, { ...dialog, allowedOverFullscreen: false }),
        client(13, { at: [0, 0], size: [50, 50], pinned: true, floating: true }),
      ],
      shown,
    );
    expect(topmostAt(stack, { x: 700, y: 400 }, new Set())).toMatchObject({
      window: { pid: 11 },
      ambiguous: false,
    });
    expect(topmostAt(stack, { x: 10, y: 10 }, new Set())?.window.pid).toBe(13);
    expect(topmostAt(stack, { x: 700, y: 400 }, new Set([11]))?.window.pid).toBe(10);
  });

  it("keeps a special Hyprland workspace above fullscreen clients", () => {
    const stack = hyprlandWindows(
      [client(10, { fullscreen: 2 }), client(11, { workspace: { id: -99 } })],
      [{ activeWorkspace: { id: 1 }, specialWorkspace: { id: -99 } }],
    );
    expect(topmostAt(stack, { x: 5, y: 5 }, new Set())?.window.pid).toBe(11);
  });

  it("on Sway, the last floating view is on top", () => {
    const tree = {
      nodes: [
        {
          type: "workspace",
          nodes: [
            {
              pid: 30,
              app_id: "foot",
              visible: true,
              rect: { x: 0, y: 0, width: 900, height: 900 },
            },
          ],
          floating_nodes: [
            {
              pid: 31,
              app_id: "pavucontrol",
              visible: true,
              rect: { x: 0, y: 0, width: 300, height: 300 },
            },
            {
              pid: 32,
              app_id: "imv",
              visible: true,
              rect: { x: 50, y: 50, width: 300, height: 300 },
            },
          ],
        },
      ],
    };
    expect(topmostAt(swayWindows(tree), { x: 100, y: 100 }, new Set())).toMatchObject({
      window: { pid: 32 },
      ambiguous: false,
    });
  });

  it("offsets Sway content from the title bar and border", () => {
    const [window] = swayWindows({
      pid: 8,
      app_id: "editor",
      visible: true,
      rect: { x: 100, y: 90, width: 900, height: 600 },
      window_rect: { x: 2, y: 20, width: 896, height: 578 },
    });
    expect(window?.frame).toEqual({ x: 102, y: 110, width: 896, height: 578 });
  });

  it("parses the X11 tools' output, including negative origins", () => {
    expect(
      parseStackingList("_NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x1a00003, 0x2c00007"),
    ).toEqual([0x1a00003, 0x2c00007]);
    expect(
      parseXwininfo(
        "Absolute upper-left X:  -1920\nAbsolute upper-left Y:  40\nWidth: 800\nHeight: 600\nMap State: IsViewable\n",
      ),
    ).toEqual({ frame: { x: -1920, y: 40, width: 800, height: 600 }, viewable: true });
    expect(
      parseXprop(
        '_NET_WM_PID(CARDINAL) = 4711\nWM_CLASS(STRING) = "navigator", "Firefox"\n_NET_WM_NAME(UTF8_STRING) = "Say \\"hi\\""\n',
      ),
    ).toEqual({ pid: 4711, appId: "Firefox", title: 'Say "hi"' });
  });

  it("finds the X11 window under the pointer beneath any number of hidden ones", async () => {
    const hidden = Array.from({ length: 70 }, (_, index) => 0x200 + index);
    const exec = async (file: string, args: string[]) => {
      const id = Number(args[1]);
      if (args[0] === "-root")
        return `_NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x100, ${hidden.map((id) => `0x${id.toString(16)}`).join(", ")}`;
      if (file === "xwininfo")
        return `Absolute upper-left X: 0\nAbsolute upper-left Y: 0\nWidth: 800\nHeight: 600\nMap State: ${id === 0x100 ? "IsViewable" : "IsUnmapped"}\n`;
      return '_NET_WM_PID(CARDINAL) = 77\nWM_CLASS(STRING) = "editor", "Editor"\n';
    };
    const found = await x11Stack({ x: 5, y: 5 }, AbortSignal.timeout(2_000), exec);
    expect(found).toMatchObject([{ pid: 77, appId: "Editor" }]);
  });
});

const output = { x: 1533, y: 0, width: 1533, height: 862 };

describe("placing point windows on Hyprland", () => {
  it("finds its own window by pid and title, not another app's window with the same title", () => {
    const clients = [
      { address: "0xaaa", pid: 900, title: "Rakazo Point 1.2", at: [0, 0], size: [10, 10] },
      { address: "0xccc", pid: 42, title: "Rakazo Point 1.2", at: [1533, 0], size: [766, 431] },
    ];
    expect(findHyprlandWindow(clients, 42, "Rakazo Point 1.2")).toEqual({
      id: "0xccc",
      frame: { x: 1533, y: 0, width: 766, height: 431 },
    });
    expect(findHyprlandWindow(clients, 42, "Rakazo Point 9.9")).toBeNull();
  });

  it("puts the cursor back where it was read, after the focus that warps it", () => {
    const place = (focus: boolean, lua: boolean) =>
      hyprlandCommands({ id: "0xbbb", frame: output }, output, focus, lua, { x: 359, y: 239 });
    expect(place(true, false).slice(-2)).toEqual([
      "focuswindow address:0xbbb",
      "movecursor 359 239",
    ]);
    expect(place(true, true).at(-1)).toBe("hl.dsp.cursor.move({ x = 359, y = 239 })");
    expect(place(false, false).at(-1)).toBe("movewindowpixel exact 1533 0,address:0xbbb");
    expect(hyprlandWarp({ x: "1; exit", y: 0 }, true)).toBeNull();
    expect(hyprlandWarp(null, true)).toBeNull();
  });

  it("strips blur and dim from only its own window titles, by rule and per window", () => {
    const pattern = new RegExp(HYPRLAND_RULE.match(/title = "([^"]+)"/)![1]!);
    for (const title of ["Rakazo Point 1.2", "Rakazo Point and Ask 3"])
      expect(pattern.test(title)).toBe(true);
    for (const title of ["Rakazo", "Rakazo Point and Ask", "Rakazo Point 1 - Firefox"])
      expect(pattern.test(title)).toBe(false);
    expect(HYPRLAND_RULE).toMatch(/no_blur = true, no_dim = true/);
    expect(SWAY_RULE).toContain(pattern.source);
    for (const lua of [true, false]) {
      const commands = hyprlandCommands({ id: "0x1", frame: output }, output, false, lua).join();
      expect(commands).toMatch(/no_blur\W+(value = ")?1/);
      expect(commands).toMatch(/no_dim\W+(value = ")?1/);
    }
  });

  it("fails a batch when Hyprland refuses any dispatch", () => {
    expect(() => checkHyprctlBatch("ok\n\nok\n\nok\n")).not.toThrow();
    expect(() => checkHyprctlBatch("ok\n\nerror 7\n")).toThrow(/error 7/);
    expect(() => checkHyprctlBatch("")).toThrow();
  });

  it("maps to logical layout pixels with the monitor offset on a scaled output", () => {
    const monitors = [
      { x: 0, y: 0, width: 2560, height: 1440, scale: 1, transform: 0 },
      { x: 2560, y: 0, width: 2880, height: 1800, scale: 1.5, transform: 0 },
    ];
    const display = { x: 2560, y: 0, width: 1920, height: 1200 };
    expect(toLayout({ x: 2660, y: 300, width: 315, height: 54 }, display, monitors)).toEqual({
      x: 2660,
      y: 300,
      width: 315,
      height: 54,
    });
    const physical = { x: 2560, y: 0, width: 2880, height: 1800 };
    expect(toLayout({ x: 2710, y: 450, width: 630, height: 108 }, physical, monitors)).toEqual({
      x: 2660,
      y: 300,
      width: 420,
      height: 72,
    });
    const fractional = [{ x: 0, y: 0, width: 2560, height: 1440, scale: 1.6666666, transform: 0 }];
    const rect = { x: 600.4, y: 300.6, width: 315, height: 54 };
    expect(
      hyprlandCommands(
        { id: "0x1", frame: output },
        toLayout(rect, { x: 0, y: 0, width: 1536, height: 864 }, fractional),
        false,
        true,
      ).slice(-2),
    ).toEqual([
      'hl.dsp.window.resize({ window = "address:0x1", x = 315, y = 54, relative = false })',
      'hl.dsp.window.move({ window = "address:0x1", x = 600, y = 301, relative = false })',
    ]);
    expect(
      toLayout(
        { x: 1000, y: 500, width: 525, height: 90 },
        { x: 0, y: 0, width: 2560, height: 1440 },
        fractional,
      ),
    ).toMatchObject({ x: expect.closeTo(600, 3), width: expect.closeTo(315, 3) });
    const rotated = [{ x: -1080, y: 0, width: 1920, height: 1080, scale: 1, transform: 1 }];
    expect(
      toLayout(
        { x: -980, y: 100, width: 10, height: 10 },
        { x: -1080, y: 0, width: 1080, height: 1920 },
        rotated,
      ),
    ).toEqual({ x: -980, y: 100, width: 10, height: 10 });
  });

  it("maps the compositor cursor back to the display it is on", () => {
    const monitors = [
      { x: 0, y: 0, width: 2560, height: 1440, scale: 1, transform: 0 },
      { x: 2560, y: 0, width: 2880, height: 1800, scale: 1.5, transform: 0 },
    ];
    const displays = [
      { bounds: { x: 0, y: 0, width: 2560, height: 1440 } },
      { bounds: { x: 2560, y: 0, width: 2880, height: 1800 } },
    ];
    expect(fromLayout({ x: 2660, y: 300 }, displays, monitors)).toEqual({ x: 2710, y: 450 });
    expect(fromLayout({ x: 100, y: 50 }, displays, monitors)).toEqual({ x: 100, y: 50 });
    expect(fromLayout({ x: 9000, y: 0 }, displays, monitors)).toBeNull();
    expect(fromLayout({ x: "1", y: 0 }, displays, monitors)).toBeNull();
    expect(fromLayout(null, displays, monitors)).toBeNull();
  });
});

describe("confirming where the compositor put an overlay", () => {
  const first = { id: 71, bounds: { x: 0, y: 0, width: 1536, height: 864 } };
  const second = { id: 72, bounds: { x: 1536, y: 0, width: 1536, height: 864 } };
  const reported = { x: 0, y: 0, width: 1536, height: 864 };
  const monitors = [
    { name: "WAYLAND-1", x: 0, y: 0, width: 2560, height: 1440, scale: 1.67, transform: 0 },
    { name: "HEADLESS-2", x: 1536, y: 0, width: 2560, height: 1440, scale: 1.67, transform: 0 },
  ];
  async function placeOn({ id, bounds }: typeof first, moves = true) {
    const title = `Rakazo Point ${id - 70}.${id}`;
    const client = {
      pid: 7,
      title,
      address: "0x1",
      at: [200, 100],
      size: [1536, 864],
      monitor: 0,
      floating: true,
      pinned: true,
      mapped: true,
      hidden: false,
    };
    const dir = await serve("hypr/sig/.socket.sock", (request, socket) => {
      const asked = String(request);
      const move = /movewindowpixel exact (-?\d+) (-?\d+),/.exec(asked);
      if (move && moves) client.at = [Number(move[1]), Number(move[2])];
      if (asked === "j/clients") socket.end(JSON.stringify([client]));
      else if (asked === "j/monitors") socket.end(JSON.stringify(monitors));
      else
        socket.end(
          asked
            .split(" ; ")
            .map(() => "ok")
            .join("\n"),
        );
    });
    vi.stubEnv("XDG_RUNTIME_DIR", dir);
    vi.stubEnv("HYPRLAND_INSTANCE_SIGNATURE", "sig");
    cleanups.push(() => vi.unstubAllEnvs());
    const placement = { kind: "overlay", rect: bounds, display: bounds, focus: false } as const;
    const placed = await createLinuxPlacer("hyprland", 7)!.place(
      title,
      placement,
      Promise.resolve(null),
    );
    return { client, accepted: overlayInPlace(reported, bounds, placed) };
  }

  it.each([
    ["the first display", first, [0, 0]],
    ["a second display", second, [1536, 0]],
  ])(
    "accepts picks on %s when Hyprland prints a rounded scale and keeps the window's size",
    async (_name, display, at) => {
      const { client, accepted } = await placeOn(display);
      expect([client.at, client.size]).toEqual([at, [1536, 864]]);
      expect(accepted).toBe(true);
    },
  );

  it("drops picks on an overlay Hyprland left away from its display", async () => {
    expect((await placeOn(second, false)).accepted).toBe(false);
  });
});

describe("placing point windows on Sway", () => {
  it("finds a floating window deep in the tree and places it by container id", () => {
    const name = "Rakazo Point and Ask 1";
    const tree = {
      id: 1,
      nodes: [
        {
          id: 2,
          nodes: [{ id: 3, pid: 7, name, rect: output }],
          floating_nodes: [{ id: 4, pid: 42, name, rect: { ...output, x: 9 } }],
        },
      ],
    };
    const found = findSwayWindow(tree, 42, name);
    expect(found?.id).toBe("4");
    const placed = swayCommand(found!, {
      kind: "overlay",
      rect: { x: 10.4, y: 20, width: 315, height: 54 },
      display: output,
      focus: true,
    });
    expect(placed).toMatch(
      /^\[con_id=4\] .*border none.*sticky enable.*position 10 px 20 px, focus$/,
    );
    expect(findSwayWindow(tree, 42, "Rakazo Point and Ask 2")).toBeNull();
  });
});

describe("focus restore", () => {
  it("remembers the focused window of another app and refocuses it", () => {
    expect(focusedWindow("hyprland", { address: "0x55aa", pid: 300 }, 100)).toBe("0x55aa");
    expect(focusedWindow("hyprland", { address: "0x55aa", pid: 100 }, 100)).toBeNull();
    expect(focusedWindow("hyprland", { address: "rm -rf", pid: 300 }, 100)).toBeNull();
    const tree = {
      nodes: [
        {
          nodes: [
            { id: 4, pid: 300, focused: false },
            { id: 9, pid: 301, focused: true },
          ],
        },
      ],
    };
    expect(focusedWindow("sway", tree, 100)).toBe("9");
    expect(refocusCommand("sway", "9", false)).toBe("[con_id=9] focus");
    expect(refocusCommand("hyprland", "0x55aa", false)).toBe("focuswindow address:0x55aa");
    expect(refocusCommand("hyprland", "0x55aa", true)).toBe(
      'hl.dsp.focus({ window = "address:0x55aa" })',
    );
  });
});
