import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PointBackend } from "./point-backend.js";
import type { PointHost } from "./point-controller.js";
import { createPointController, liveWindowTarget } from "./point-controller.js";
import type { OverlayFrame } from "./point-overlays.js";
import type { RawHit } from "./point-target.js";

const display = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1600, height: 900 },
  workArea: { x: 0, y: 0, width: 1600, height: 900 },
  scaleFactor: 1,
};
const URL = "https://rakazo.example";

import { deferred } from "@rakazo/core/test-async";

const flush = () => vi.advanceTimersByTimeAsync(0);
type Panel = ReturnType<PointHost["panelFor"]> & {
  bounds: typeof display.bounds;
  destroyed: boolean;
};
const cell = (x: number): RawHit => ({
  status: "ok",
  window: {
    pid: 4242,
    appId: "sheets",
    app: "Sheets",
    title: "Budget",
    frame: { x: 0, y: 0, width: 1600, height: 900 },
  },
  chain: [{ role: "AXCell", value: `cell ${x}`, frame: { x, y: 100, width: 80, height: 24 } }],
});
const bots = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: `bot-${index}`, name: `Bot ${index}` }));

function setup(options: { enabled?: boolean; wayland?: boolean; mac?: boolean } = {}) {
  let enabled = options.enabled ?? true;
  let panel: Panel | null = null;
  const opened: Panel[] = [];
  const frames: OverlayFrame[] = [];
  const restore = vi.fn();
  const shot = deferred<never[]>();
  function open() {
    const win: Panel = {
      bounds: { x: 0, y: 0, width: 400, height: 130 },
      destroyed: false,
      getBounds: () => win.bounds,
      setBounds(rect) {
        win.bounds = rect as Panel["bounds"];
      },
      getTitle: () => "Rakazo Point and Ask 1",
      show: vi.fn(),
      hide: vi.fn(),
      focus: vi.fn(),
      isDestroyed: () => win.destroyed,
      destroy() {
        win.destroyed = true;
        if (panel === win) panel = null;
        point.panelClosed(win);
      },
    };
    opened.push(win);
    return win;
  }
  const backend = {
    switchApp: vi.fn(async () => ({ pid: 4123, appId: "example.notes", name: "Notes" })),
    highlight: vi.fn(async () => ({ x: 450, y: 110, width: 50, height: 18 })),
    hit: vi.fn(async (at: { x: number }) => cell(Math.floor(at.x / 100) * 100)),
    windowsIn: vi.fn(async () => [{ ...cell(0).window!, title: "Budget" }]),
    remember: vi.fn(async () => {}),
    restore: vi.fn(async () => {}),
    warm: vi.fn(),
    stop: vi.fn(),
  } satisfies PointBackend;
  const overlays = {
    prepare: vi.fn(),
    open: vi.fn(),
    close: vi.fn(),
    dispose: vi.fn(),
    hold: vi.fn(),
    focusOn: vi.fn(),
    render: (frame: (on: typeof display) => OverlayFrame) => void frames.push(frame(display)),
    hide: () => restore,
  };
  const confirmLive = vi.fn<PointHost["confirmLive"]>(async () => true);
  const host: PointHost = {
    confirmLive,
    platform: options.mac ? "darwin" : "win32",
    wayland: options.wayland ?? false,
    ownPids: new Set([1]),
    permissions: {
      isTrustedAccessibilityClient: () => true,
      getMediaAccessStatus: () => "granted",
      requestScreenCapture: async () => {},
    },
    placer: null,
    overlays,
    displays: () => [display],
    displayNear: () => display,
    ownFrames: () => [],
    pointer: () => ({ x: 150, y: 110 }),
    locked: () => false,
    enabled: () => enabled,
    targetUrl: () => URL,
    backend: () => backend,
    panel: () => panel,
    takePanel() {
      const taken = panel;
      panel = null;
      return taken;
    },
    panelFor: (_url, spare) => (panel = (!spare && panel) || open()),
    panelUrl: () => URL,
    send: vi.fn(),
    shoot: () => shot.promise,
    icon: async () => undefined,
    bot: (value) => value as { id: string; name: string },
    reducedMotion: () => true,
    savedPanel: () => undefined,
    savePanel: vi.fn(),
  };
  const point = createPointController(host);
  async function pick(x: number) {
    point.pointer(display, x, 110, false);
    await flush();
  }
  async function ask(x: number) {
    await point.activate();
    point.setBots(bots(2), null, "me");
    await pick(x);
    return point.state()!;
  }
  return {
    point,
    confirmLive,
    permissions: host.permissions,
    backend,
    overlays,
    opened,
    frames,
    restore,
    shot,
    pick,
    ask,
    enable(value: boolean) {
      enabled = value;
    },
    spare: () => vi.advanceTimersByTime(1_000),
  };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("Point and Ask controller", () => {
  it("keeps the first-use hint through hover and clears it on selection", async () => {
    const { point, frames, pick } = setup();
    await point.activate(true);
    await flush();
    expect(frames.at(-1)?.hover?.kind).toBe("target");
    expect(frames.at(-1)?.notice).toBeTruthy();
    await pick(150);
    expect(frames.at(-1)?.notice).toBeNull();
    point.invalidate();
    await point.activate();
    await flush();
    expect(frames.at(-1)?.notice).toBeNull();
  });

  it("leaves the Mac permission prompt clickable before opening any picker", async () => {
    const { point, permissions, overlays, backend } = setup({ mac: true });
    permissions.isTrustedAccessibilityClient = vi.fn(() => false);
    await point.activate();
    expect(permissions.isTrustedAccessibilityClient).toHaveBeenCalledWith(true);
    expect(overlays.open).not.toHaveBeenCalled();
    expect(backend.hit).not.toHaveBeenCalled();
    expect(point.phase).toBeNull();
  });

  it("launches Live at the top of the display without copying the field under the pointer", async () => {
    const { point, opened, confirmLive, frames, overlays, backend } = setup({ mac: true });
    Object.assign(backend, { focusedApp: async () => cell(100) });
    backend.hit.mockResolvedValue({ status: "ambiguous" });
    point.setBots([], null, "me");
    await point.activate(false, "pointer");
    await flush();
    const state = point.state()!;
    expect(overlays.open).toHaveBeenCalledWith([display], null, true);
    expect(state).toMatchObject({ phase: "composing", startLive: true });
    expect(state.sources[0]?.source).toMatchObject({ app: "Sheets", text: "Sheets" });
    expect(frames.at(-1)?.picks).toEqual([]);
    expect(confirmLive).not.toHaveBeenCalled();
    const grant = await point.shareWindow(state.session, true);
    expect(confirmLive).toHaveBeenCalledWith("Sheets", true, "me", undefined);
    const win = opened.at(-1)!;
    point.layout(184);
    expect(win.bounds.x + win.bounds.width / 2).toBe(800);
    expect(win.bounds.y).toBeLessThan(30);
    point.invalidate();
    expect(liveWindowTarget(grant!)).toBeUndefined();
  });

  it("confirms Live with an owner while the bot roster is loading", async () => {
    const { point, confirmLive } = setup({ mac: true });
    await point.activate(false, "pointer");
    await flush();
    const { session } = point.state()!;
    expect(await point.shareWindow(session, true)).toBeUndefined();
    expect(confirmLive).not.toHaveBeenCalled();
    point.setBots([], null, "me");
    await point.shareWindow(session, true);
    expect(confirmLive).toHaveBeenCalledWith(expect.any(String), true, "me", undefined);
  });

  it("binds hands-free mode to the approved desktop grant only", async () => {
    const { point, confirmLive } = setup({ mac: true });
    point.setBots([], null, "me");
    await point.activate(false, "pointer");
    await flush();
    confirmLive.mockResolvedValueOnce("handsFree");
    const session = point.state()!.session;
    const grant = (await point.shareWindow(session, true))!;
    const target = liveWindowTarget(grant)!;
    const signal = new AbortController().signal;
    expect(await target.session?.(signal)).toMatchObject({ handsFree: true });
    const renewed = (await point.shareWindow(session, true))!;
    expect(await target.session?.(signal)).toBeUndefined();
    expect(await liveWindowTarget(renewed)?.session?.(signal)).not.toHaveProperty("handsFree");
    point.close("closed");
  });

  it("runs without bots and retires the old process when changing apps", async () => {
    const { point, backend } = setup({ mac: true });
    point.setBots([], null, "me");
    await point.activate(false, "pointer");
    await flush();
    const state = point.state()!;
    expect(state.botId).toBeNull();
    expect(state.sources).toHaveLength(1);
    const grant = (await point.shareWindow(state.session, true))!;
    const original = liveWindowTarget(grant)!;
    const previous = original.signal;
    const signal = new AbortController().signal;
    expect(await original.session?.(signal, "Notes")).toEqual({
      app: "example.notes",
      name: "Notes",
    });
    expect(previous.aborted).toBe(true);
    const next = liveWindowTarget(grant)!;
    expect(next.pid).toBe(4123);
    await point.highlight(state.session, "New", "8");
    expect(backend.highlight).toHaveBeenCalledWith(4123, "New", expect.any(AbortSignal), "8");
    point.close("locked");
    expect(next.signal.aborted).toBe(true);
    expect(await next.session?.(signal, "Sheets")).toBeUndefined();
    expect(backend.switchApp).toHaveBeenCalledOnce();
  });

  it.each(["own", "none"] as const)(
    "starts Live without sharing a window on %s",
    async (status) => {
      const { point, backend, frames } = setup({ mac: true });
      point.setBots([], null, "me");
      Object.assign(backend, { focusedApp: async () => ({ status }) });
      await point.activate(false, "pointer");
      const state = point.state()!;
      expect(state).toMatchObject({ phase: "composing", startLive: true, sources: [] });
      const grant = await point.shareWindow(state.session, true);
      const target = liveWindowTarget(grant!)!;
      expect(target.appId).toBe("");
      const signal = new AbortController().signal;
      await target.session?.(signal, "Notes");
      expect(target).toMatchObject({ pid: 4123, appId: "example.notes" });
      await point.highlight(state.session, "New", "8");
      expect(frames.at(-1)?.picks).toMatchObject([{ app: "Notes", label: "New" }]);
      point.close("closed");
      expect(target.signal.aborted).toBe(true);
    },
  );

  it("dismisses a blocked Live shortcut without requiring another click", async () => {
    const { point, backend, pick, confirmLive } = setup({ mac: true });
    point.setBots(bots(1), null, "me");
    backend.hit.mockResolvedValueOnce({
      ...cell(100),
      chain: [{ role: "AXTextField", protected: true }],
    });
    await point.activate(false, "pointer");
    await flush();
    expect(point.phase).toBe("picking");
    expect(confirmLive).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2500);
    expect(point.phase).toBeNull();
    await point.activate(false, "pointer");
    expect(point.state()).toMatchObject({ phase: "composing", startLive: true });
    point.invalidate();
    await point.activate();
    await pick(210);
    expect(point.state()?.startLive).toBeUndefined();
  });

  it("ties image access to the panel session and selected process", async () => {
    const { point, ask, confirmLive } = setup({ mac: true });
    const { session } = await ask(150);
    expect(await point.shareWindow(session - 1, true)).toBeUndefined();
    expect(confirmLive).not.toHaveBeenCalled();
    confirmLive.mockResolvedValueOnce(false);
    expect(await point.shareWindow(session, true)).toBeUndefined();
    const pending = point.shareWindow(session, true);
    await point.shareWindow(session, false);
    expect(await pending).toBeUndefined();
    const grant = (await point.shareWindow(session, true))!;
    const signal = liveWindowTarget(grant)?.signal;
    expect(signal?.aborted).toBe(false);
    expect(liveWindowTarget(grant)).toMatchObject({ pid: 4242, appId: "sheets" });
    expect(liveWindowTarget(grant)?.session).toBeUndefined();
    expect(point.liveApp()).toBe("sheets");
    expect(point.liveAlternate()).toBeUndefined();
    expect(liveWindowTarget("wrong")).toBeUndefined();
    point.invalidate();
    expect(signal?.aborted).toBe(true);
  });

  it("guides within a Windows window whose title exceeds 512 characters", async () => {
    const { point, backend, ask, frames } = setup();
    const { session } = await ask(150);
    await point.shareWindow(session, true);
    const title = "A".repeat(1024);
    await point.highlight(session, "File", title);
    expect(backend.highlight).toHaveBeenCalledWith(4242, "File", expect.any(AbortSignal), title);
    expect(frames.at(-1)?.picks[0]?.label).toBe("File");
    await point.shareWindow(session, false);
  });

  it("guides within the selected process without changing the source or applying stale requests", async () => {
    const { point, backend, ask, frames } = setup({ mac: true });
    const state = await ask(150);
    await point.highlight(state.session, "File", "8");
    await point.shareWindow(state.session, true);
    await point.highlight(state.session - 1, "File", "8");
    expect(backend.highlight).not.toHaveBeenCalled();
    await point.highlight(state.session, "File", "8");
    expect(backend.highlight).toHaveBeenCalledWith(4242, "File", expect.any(AbortSignal), "8");
    expect(frames.at(-1)?.picks[0]).toMatchObject({ label: "File", rect: { x: 450 } });
    expect(point.state()).toEqual(state);
    await point.shareWindow(state.session, false);
    await point.highlight(state.session, "File", "8");
    expect(backend.highlight).toHaveBeenCalledTimes(1);
    expect(frames.at(-1)?.picks[0]?.rect.x).toBe(100);
    await vi.advanceTimersByTimeAsync(3000);
    expect(frames.at(-1)?.picks[0]?.rect.x).toBe(100);
  });

  it("highlights what is under the pointer, then hands a click to the composer", async () => {
    const { point, frames, pick, opened } = setup();
    await point.activate();
    point.setBots(bots(2), null, "me");
    await flush();
    expect(frames.at(-1)).toMatchObject({
      bot: { name: "Bot 0" },
      hover: { kind: "target", rect: { x: 100, y: 100, width: 80, height: 24 }, app: "Sheets" },
      held: false,
      notice: null,
    });
    expect(point.state()).toMatchObject({ phase: "picking", sources: [] });
    await pick(320);
    expect(point.state()).toMatchObject({
      phase: "composing",
      botId: "bot-0",
      sources: [{ source: { app: "Sheets", role: "cell", label: "cell 300" } }],
    });
    expect(frames.at(-1)).toMatchObject({
      bot: { name: "" },
      hover: null,
      picks: [
        { rect: { x: 300, y: 100, width: 80, height: 24 }, app: "Sheets", label: "cell 300" },
      ],
      below: false,
      held: true,
    });
    expect(opened[0]!.show).toHaveBeenCalled();
    expect(opened[0]!.bounds.y).toBeGreaterThan(84);
    point.sent(point.state()!.session);
    expect(frames.at(-1)).toMatchObject({ picks: [], cursor: { x: 320, y: 110 }, held: true });
  });

  it("dismisses the no-bot notice on blur without taking focus back", async () => {
    const { point, pick, opened, backend } = setup();
    await point.activate();
    point.setBots([], null, "me");
    await pick(320);
    expect(point.phase).toBe("composing");
    point.panelBlurred(opened[0]!);
    expect(point.phase).toBeNull();
    expect(backend.restore).not.toHaveBeenCalled();
  });

  it("refuses a Rakazo window over a previous target", async () => {
    const { point, pick, frames, backend } = setup({ mac: true });
    await point.activate();
    await flush();
    expect(frames.at(-1)?.hover?.kind).toBe("target");
    backend.hit.mockResolvedValue({ status: "own" });
    await pick(150);
    expect(frames.at(-1)?.hover?.kind).toBe("refused");
    expect(point.phase).toBe("picking");
    expect(point.state()?.sources).toEqual([]);
  });

  it("clears stale screen markings on app switch without losing the selection", async () => {
    const { point, ask, frames, opened } = setup();
    await ask(320);
    const before = point.state();
    expect(frames.at(-1)?.picks).toHaveLength(1);
    point.panelBlurred(opened[0]!);
    expect(frames.at(-1)).toMatchObject({ picks: [], cursor: null, hover: null });
    expect(point.state()).toEqual(before);
  });

  it("on Wayland, keeps the pick marked while composing and clears the screen once sent", async () => {
    const { point, ask, frames, overlays } = setup({ wayland: true });
    const { session } = await ask(320);
    expect(overlays.hold).toHaveBeenCalled();
    expect(overlays.close).not.toHaveBeenCalled();
    expect(frames.at(-1)?.picks).toHaveLength(1);
    point.sent(session);
    expect(overlays.close).toHaveBeenCalled();
  });

  it("puts the chip under an element whose composer had to open above it", async () => {
    const { point, frames, backend } = setup();
    backend.hit.mockImplementation(async () => {
      const hit = cell(300);
      hit.chain![0]!.frame!.y = 860;
      return hit;
    });
    await point.activate();
    point.setBots(bots(2), null, "me");
    point.pointer(display, 320, 870, false);
    await flush();
    expect(frames.at(-1)).toMatchObject({ picks: [{ rect: { y: 860 } }], below: true });
  });

  it("opens the chat panel once the pick is sent, and keeps it for the next pick", async () => {
    const { point, ask, opened } = setup();
    const first = await ask(320);
    point.sent(first.session);
    expect(point.state()).toMatchObject({ phase: "panel", sources: [] });
    await point.activate();
    expect(opened).toHaveLength(1);
    expect(opened[0]!.hide).toHaveBeenCalled();
    expect(point.state()).toMatchObject({ phase: "panel" });
  });

  it("keeps a new pick when the receipt of an earlier send arrives late", async () => {
    const { point, ask, pick } = setup();
    const first = await ask(320);
    point.sent(first.session);
    await point.activate();
    await pick(520);
    point.sent(first.session);
    expect(point.state()).toMatchObject({ sources: [{ source: { label: "cell 500" } }] });
    point.sent(point.state()!.session);
    expect(point.state()).toMatchObject({ phase: "panel", sources: [] });
  });

  it.each([
    ["Escape", "cancelled", 1],
    ["the screen locking", "locked", 0],
  ] as const)("returns focus to the previous app after %s", async (_name, reason, restored) => {
    const { point, ask, backend, overlays, opened } = setup();
    await ask(320);
    if (reason === "cancelled") point.key("Escape", undefined);
    else point.close(reason);
    expect(point.phase).toBeNull();
    expect(backend.restore).toHaveBeenCalledTimes(restored);
    expect(overlays.close).toHaveBeenCalled();
    expect(opened[0]!.destroyed).toBe(true);
  });

  it.each(["new thread", "shared mode", "new consent"])(
    "drops unfinished multi-picks on %s",
    async (destination) => {
      const { point } = setup();
      await point.activate();
      const roster = (key: string) => bots(2).map((bot) => ({ ...bot, destination: key }));
      point.setBots(roster("original"), null, "me");
      point.pointer(display, 320, 110, true);
      await flush();
      expect(point.state()).toMatchObject({ phase: "picking", sources: [] });
      point.setBots(roster(destination), null, "me");
      point.key("Enter", undefined);
      expect(point.phase).toBeNull();
    },
  );

  it("fades a panel the user closed, and drops at once one whose account changed", async () => {
    const closed = setup();
    closed.point.sent((await closed.ask(320)).session);
    closed.point.invalidate(true);
    expect(closed.opened[0]!.destroyed).toBe(false);
    vi.advanceTimersByTime(300);
    expect(closed.opened[0]!.destroyed).toBe(true);

    const switched = setup();
    switched.point.sent((await switched.ask(320)).session);
    switched.point.setBots(bots(2), null, "someone else");
    expect(switched.point.phase).toBeNull();
    expect(switched.opened[0]!.destroyed).toBe(true);
  });

  it("replaces an idle spare window whose account changed", () => {
    const { point, opened, spare } = setup();
    point.reconcile();
    spare();
    point.setBots(bots(2), null, "me");
    point.setBots(bots(2), null, "someone else");
    expect(opened[0]!.destroyed).toBe(true);
    spare();
    expect(opened).toHaveLength(2);
    point.setBots(bots(2), null, "someone else");
    expect(opened[1]!.destroyed).toBe(false);
  });

  it("keeps nothing warm while the shortcut is off, and still works from the tray", async () => {
    const { point, ask, overlays, backend, opened, spare, enable } = setup({ enabled: false });
    point.reconcile();
    point.displaysChanged();
    spare();
    expect(opened).toHaveLength(0);
    expect(overlays.prepare).not.toHaveBeenCalled();
    expect(backend.warm).not.toHaveBeenCalled();
    expect((await ask(320)).phase).toBe("composing");
    point.key("Escape", undefined);
    await flush();
    spare();
    expect(opened).toHaveLength(1);
    expect(overlays.dispose).toHaveBeenCalled();
    enable(true);
    point.reconcile();
    spare();
    expect(opened).toHaveLength(2);
    expect(overlays.prepare).toHaveBeenCalled();
    expect(backend.warm).toHaveBeenCalled();
    enable(false);
    point.reconcile();
    expect(opened[1]!.destroyed).toBe(true);
    expect(backend.stop).toHaveBeenCalled();
  });

  it("puts the overlays back after a region shot, but not into a later session", async () => {
    const drag = async (run: ReturnType<typeof setup>) => {
      await run.point.activate();
      void run.point.region(display, [200, 200, 300, 200, false]);
      await vi.advanceTimersByTimeAsync(60);
    };
    const kept = setup();
    await drag(kept);
    kept.shot.resolve([]);
    await flush();
    expect(kept.restore).toHaveBeenCalledTimes(1);

    const reopened = setup();
    await drag(reopened);
    reopened.point.key("Escape", undefined);
    await reopened.point.activate();
    reopened.shot.resolve([]);
    await flush();
    expect(reopened.restore).not.toHaveBeenCalled();
  });

  it("never substitutes the first private bot for an unavailable target", async () => {
    const { point } = setup();
    await point.activate();
    point.setBots([], null, "me");
    expect(point.state()?.botId).toBeNull();
    point.setBots(bots(2), "missing", "me");
    expect(point.state()).toBeNull();
  });

  it("keeps the chosen bot when it sits beyond the roster limit", async () => {
    const { point } = setup();
    await point.activate();
    point.setBots(bots(60), "bot-55", "me");
    expect(point.state()).toMatchObject({ botId: "bot-55" });
    point.setBots(bots(60), null, "me");
    expect(point.state()).toMatchObject({ botId: "bot-55" });
    point.key("Tab", undefined);
    expect(point.state()).toMatchObject({ botId: "bot-0" });
  });

  it("forgets the account of a spare it destroyed when the shortcut was turned off", async () => {
    const { point, pick, enable, spare } = setup();
    point.reconcile();
    spare();
    point.setBots(bots(2), null, "me");
    enable(false);
    point.reconcile();
    await point.activate();
    await pick(320);
    expect(point.state()).toMatchObject({ phase: "composing", botId: null, sources: [] });
  });

  it("keeps the panel's bot while picking again from it", async () => {
    const { point, ask } = setup();
    point.sent((await ask(320)).session);
    await point.activate();
    point.key("Tab", undefined);
    expect(point.state()).toMatchObject({ phase: "panel", botId: "bot-0" });
  });

  it("keeps both the click and what was typed before the click was resolved", async () => {
    const { point, backend } = setup();
    await point.activate();
    point.setBots(bots(2), null, "me");
    await flush();
    const slow = deferred<RawHit>();
    backend.hit.mockReturnValueOnce(slow.promise);
    point.pointer(display, 320, 110, false);
    point.key("Type", "w");
    point.key("Type", "h");
    expect(point.phase).toBe("picking");
    slow.resolve(cell(300));
    await flush();
    expect(point.state()).toMatchObject({
      phase: "composing",
      typed: "wh",
      sources: [{ source: { label: "cell 300" } }],
    });
  });

  it("stops the helper of a tray-only session only after it gave the focus back", async () => {
    const { point, ask, backend } = setup({ enabled: false });
    const back = deferred<void>();
    backend.restore.mockReturnValueOnce(back.promise);
    await ask(320);
    point.key("Escape", undefined);
    await flush();
    expect(backend.stop).not.toHaveBeenCalled();
    back.resolve();
    await flush();
    expect(backend.stop).toHaveBeenCalled();
  });
});
