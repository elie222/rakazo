import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  attachHostBar,
  attachViewMemory,
  createResilientRfb,
} from "../../computer/remote-connection.js";
import { COMPUTER_IMAGE_CONTEXT_FILES } from "./computer-image-files.js";

type Listener = (event: { detail?: unknown }) => void;

class FakeRfb {
  static made: FakeRfb[] = [];
  listeners = new Map<string, Set<Listener>>();
  viewOnly = false;
  scaleViewport = false;
  background = "rgb(40, 40, 40)";
  _rfbConnectionState = "connecting";
  _canvas = { width: 1280, height: 800, toDataURL: vi.fn(() => "data:image/jpeg;base64,AAAA") };
  sendKey = vi.fn();
  focus = vi.fn();
  disconnect = vi.fn();
  constructor(
    readonly target: unknown,
    readonly url: string,
  ) {
    FakeRfb.made.push(this);
  }
  addEventListener(type: string, listener: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)?.add(listener);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }
  fire(type: string, detail: unknown = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener({ detail });
  }
  connected() {
    this._rfbConnectionState = "connected";
    this.fire("connect");
  }
  dropped(clean = false) {
    this._rfbConnectionState = "disconnected";
    this.fire("disconnect", { clean });
  }
}

function pageTarget(visibilityState = "visible") {
  const listeners = new Map<string, (event?: { target: unknown }) => void>();
  return {
    visibilityState,
    listeners,
    addEventListener: (type: string, listener: (event?: { target: unknown }) => void) =>
      listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
  };
}

function fixture() {
  const page = pageTarget();
  const win = pageTarget();
  const target = { style: {} as Record<string, string> };
  const rfb = createResilientRfb({
    RFB: FakeRfb as never,
    target,
    url: "wss://screen.test/websockify",
    documentTarget: page,
    windowTarget: win,
  }) as unknown as FakeRfb & { disconnect(): void };
  const events: string[] = [];
  for (const type of ["connect", "disconnect", "connectionlost"]) {
    rfb.addEventListener(type, () => events.push(type));
  }
  const latest = () => FakeRfb.made.at(-1) as FakeRfb;
  const setVisible = (visible: boolean) => {
    page.visibilityState = visible ? "visible" : "hidden";
    page.listeners.get("visibilitychange")?.();
  };
  return { events, latest, page, rfb, setVisible, target, win };
}

describe("createResilientRfb", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeRfb.made = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reconnects by itself after a drop, without reporting a lost connection", () => {
    const { events, latest } = fixture();
    const first = latest();
    first.connected();
    first.dropped();
    vi.advanceTimersByTime(0);
    expect(FakeRfb.made).toHaveLength(2);
    latest().connected();
    expect(events).toEqual(["connect", "disconnect", "connect"]);
  });

  it("says once that a working screen is reconnecting, and it ends with the new connection", () => {
    const { latest, rfb, setVisible } = fixture();
    const seen: string[] = [];
    for (const type of ["reconnecting", "connect", "connectionlost"]) {
      rfb.addEventListener(type, () => seen.push(type));
    }
    latest().connected();
    latest().dropped();
    vi.advanceTimersByTime(0);
    latest().dropped();
    vi.advanceTimersByTime(250);
    latest().connected();
    setVisible(false);
    vi.advanceTimersByTime(5000);
    setVisible(true);
    latest().connected();
    expect(seen).toEqual(["connect", "reconnecting", "connect", "reconnecting", "connect"]);
  });

  it("ends reconnecting at a lost connection, and says it again for the next outage", () => {
    const { latest, rfb, setVisible } = fixture();
    const seen: string[] = [];
    for (const type of ["reconnecting", "connect", "connectionlost"]) {
      rfb.addEventListener(type, () => seen.push(type));
    }
    latest().connected();
    latest().dropped();
    for (let elapsed = 0; elapsed < 40_000 && !seen.includes("connectionlost"); elapsed += 100) {
      vi.advanceTimersByTime(100);
      if (latest()._rfbConnectionState === "connecting") latest().dropped();
    }
    expect(seen).toEqual(["connect", "reconnecting", "connectionlost"]);
    setVisible(false);
    vi.advanceTimersByTime(5000);
    setVisible(true);
    expect(seen.at(-1)).toBe("reconnecting");
  });

  it("never says reconnecting for a connection the computer refused", () => {
    const { latest, rfb } = fixture();
    const seen: string[] = [];
    rfb.addEventListener("reconnecting", () => seen.push("reconnecting"));
    latest().connected();
    latest().fire("securityfailure", { reason: "no" });
    latest().dropped();
    vi.advanceTimersByTime(60_000);
    expect(seen).toEqual([]);
  });

  it("never says reconnecting for a first connection that failed", () => {
    const { latest, rfb } = fixture();
    const seen: string[] = [];
    rfb.addEventListener("reconnecting", () => seen.push("reconnecting"));
    latest().dropped();
    vi.advanceTimersByTime(60_000);
    expect(seen).toEqual([]);
  });

  it("gives the new connection the same settings", () => {
    const { latest, rfb } = fixture();
    rfb.viewOnly = true;
    rfb.scaleViewport = true;
    latest().connected();
    latest().dropped();
    vi.advanceTimersByTime(0);
    expect(latest()).not.toBe(FakeRfb.made[0]);
    expect(latest().viewOnly).toBe(true);
    expect(latest().scaleViewport).toBe(true);
  });

  it("sends keys through whichever connection is live, even from a kept function", () => {
    const { latest, rfb } = fixture();
    const send = rfb.sendKey.bind(rfb);
    const first = latest();
    first.connected();
    first.dropped();
    vi.advanceTimersByTime(0);
    latest().connected();
    send(0x61, "KeyA", true);
    expect(latest().sendKey).toHaveBeenCalledWith(0x61, "KeyA", true);
    expect(first.sendKey).not.toHaveBeenCalled();
  });

  it("keeps the last picture until the new connection has drawn", () => {
    const { latest, target } = fixture();
    latest().connected();
    vi.advanceTimersByTime(1500);
    latest().dropped();
    expect(target.style.backgroundImage).toContain("data:image/jpeg");
    vi.advanceTimersByTime(0);
    expect(latest().background).toBe("transparent");
    latest().connected();
    expect(target.style.backgroundImage).toContain("data:image/jpeg");
    vi.advanceTimersByTime(1500);
    expect(target.style.backgroundImage).toBe("");
  });

  it("waits for the page to come back instead of retrying while hidden", () => {
    const { latest, setVisible } = fixture();
    latest().connected();
    setVisible(false);
    latest().dropped();
    vi.advanceTimersByTime(120_000);
    expect(FakeRfb.made).toHaveLength(1);
    setVisible(true);
    expect(FakeRfb.made).toHaveLength(2);
  });

  it("does not count time in another app against reconnecting", () => {
    const { events, latest, setVisible } = fixture();
    latest().connected();
    setVisible(false);
    latest().dropped();
    vi.advanceTimersByTime(600_000);
    setVisible(true);
    expect(events).not.toContain("connectionlost");
  });

  it("replaces a socket that may have died during a longer visit elsewhere", () => {
    const { latest, setVisible } = fixture();
    const first = latest();
    first.connected();
    setVisible(false);
    vi.advanceTimersByTime(4000);
    setVisible(true);
    expect(first.disconnect).toHaveBeenCalled();
    expect(FakeRfb.made).toHaveLength(2);
  });

  it("keeps a healthy connection through a quick switch", () => {
    const { latest, setVisible } = fixture();
    const first = latest();
    first.connected();
    setVisible(false);
    vi.advanceTimersByTime(3000);
    setVisible(true);
    expect(first.disconnect).not.toHaveBeenCalled();
    expect(FakeRfb.made).toHaveLength(1);
  });

  it("ignores a late event from a connection it already replaced", () => {
    const { events, latest, setVisible } = fixture();
    const first = latest();
    first.connected();
    setVisible(false);
    vi.advanceTimersByTime(5000);
    setVisible(true);
    const count = FakeRfb.made.length;
    events.length = 0;
    first.dropped();
    vi.advanceTimersByTime(5000);
    expect(events).toEqual([]);
    expect(FakeRfb.made).toHaveLength(count);
  });

  it("backs off, then reports a lost connection after 30 visible seconds", () => {
    const { events, latest } = fixture();
    latest().connected();
    latest().dropped();
    for (let elapsed = 0; elapsed < 40_000; elapsed += 100) {
      vi.advanceTimersByTime(100);
      const instance = latest();
      if (instance._rfbConnectionState === "connecting") instance.dropped();
      if (events.includes("connectionlost")) break;
    }
    expect(events.filter((type) => type === "connectionlost")).toHaveLength(1);
    expect(FakeRfb.made.length).toBeLessThan(20);
  });

  it("starts the allowance over after a successful reconnect", () => {
    const { events, latest } = fixture();
    latest().connected();
    for (let round = 0; round < 6; round += 1) {
      vi.advanceTimersByTime(20_000);
      latest().dropped();
      vi.advanceTimersByTime(0);
      latest().connected();
    }
    expect(events).not.toContain("connectionlost");
  });

  it("reports a first connection that never worked at once", () => {
    const { events, latest } = fixture();
    latest().dropped();
    expect(events).toEqual(["disconnect", "connectionlost"]);
    vi.advanceTimersByTime(60_000);
    expect(FakeRfb.made).toHaveLength(1);
  });

  it("does not keep retrying a connection the computer refused", () => {
    const { events, latest } = fixture();
    latest().connected();
    latest().dropped();
    vi.advanceTimersByTime(0);
    latest().fire("securityfailure", { status: 1 });
    latest().dropped();
    expect(events).toContain("connectionlost");
    const count = FakeRfb.made.length;
    vi.advanceTimersByTime(60_000);
    expect(FakeRfb.made).toHaveLength(count);
  });

  it("tries at once when the network returns", () => {
    const { latest, win } = fixture();
    latest().connected();
    latest().dropped();
    win.listeners.get("online")?.();
    expect(FakeRfb.made.length).toBeGreaterThanOrEqual(2);
  });

  it("never holds a picture the new connection had not drawn yet", () => {
    const { latest, target } = fixture();
    latest().connected();
    vi.advanceTimersByTime(1500);
    latest().dropped();
    const held = target.style.backgroundImage;
    vi.advanceTimersByTime(0);
    const second = latest();
    second._canvas.toDataURL.mockReturnValue("data:image/jpeg;base64,BLACK");
    second.connected();
    second.dropped();
    expect(target.style.backgroundImage).toBe(held);
  });

  it("keeps the last picture when a new connection drops before it has drawn", () => {
    const { latest, target } = fixture();
    latest().connected();
    vi.advanceTimersByTime(1500);
    latest().dropped();
    const held = target.style.backgroundImage;
    vi.advanceTimersByTime(0);
    latest().connected();
    vi.advanceTimersByTime(1000);
    latest().dropped();
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(1000);
    expect(target.style.backgroundImage).toBe(held);
    latest().connected();
    vi.advanceTimersByTime(1500);
    expect(target.style.backgroundImage).toBe("");
  });

  it("keeps the last picture when a connection that has not drawn yet is replaced", () => {
    const { latest, setVisible, target } = fixture();
    latest().connected();
    vi.advanceTimersByTime(1500);
    latest().dropped();
    const held = target.style.backgroundImage;
    vi.advanceTimersByTime(0);
    latest().connected();
    // A frozen page runs no timers while it is away.
    setVisible(false);
    vi.setSystemTime(Date.now() + 5000);
    setVisible(true);
    expect(FakeRfb.made).toHaveLength(3);
    vi.advanceTimersByTime(1500);
    expect(target.style.backgroundImage).toBe(held);
  });

  it("gives the keyboard back to a new connection when the screen had it", () => {
    const { latest, page } = fixture();
    const first = latest();
    first.connected();
    page.listeners.get("focusin")?.({ target: first._canvas });
    first.dropped();
    vi.advanceTimersByTime(0);
    latest().connected();
    expect(latest().focus).toHaveBeenCalled();
  });

  it("leaves the keyboard where it was when the screen did not have it", () => {
    const { latest, page } = fixture();
    const first = latest();
    first.connected();
    page.listeners.get("focusin")?.({ target: {} });
    first.dropped();
    vi.advanceTimersByTime(0);
    latest().connected();
    expect(latest().focus).not.toHaveBeenCalled();
  });

  it("starts a reconnect again when it hangs", () => {
    const { latest } = fixture();
    latest().connected();
    latest().dropped();
    vi.advanceTimersByTime(0);
    const hung = latest();
    vi.advanceTimersByTime(10_000);
    expect(hung.disconnect).toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(latest()).not.toBe(hung);
  });

  it("stops everything when closed on purpose", () => {
    const { events, latest, page, rfb, win } = fixture();
    const first = latest();
    first.connected();
    rfb.disconnect();
    expect(first.disconnect).toHaveBeenCalled();
    first.dropped(true);
    vi.advanceTimersByTime(60_000);
    expect(FakeRfb.made).toHaveLength(1);
    expect(events).not.toContain("connectionlost");
    expect(page.listeners.size).toBe(0);
    expect(win.listeners.size).toBe(0);
  });
});

describe("attachViewMemory", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function memoryFixture() {
    const saved = { scale: 2, centerX: 100, centerY: 200, free: true };
    const view = { snapshot: vi.fn(() => saved), restore: vi.fn() };
    const parentTarget = { postMessage: vi.fn() };
    let listener: ((event: object) => void) | undefined;
    const windowTarget = {
      addEventListener: (_type: string, next: (event: object) => void) => {
        listener = next;
      },
      removeEventListener: () => {
        listener = undefined;
      },
    };
    const memory = attachViewMemory(view, { windowTarget, parentTarget });
    return { listen: () => listener, memory, parentTarget, saved, view };
  }

  it("reports a burst of changes once", () => {
    const { memory, parentTarget, saved } = memoryFixture();
    memory.changed();
    memory.changed();
    memory.changed();
    vi.advanceTimersByTime(250);
    expect(parentTarget.postMessage).toHaveBeenCalledOnce();
    expect(parentTarget.postMessage).toHaveBeenCalledWith({ rakazoScreenView: saved }, "*");
  });

  it("restores only what its parent sends", () => {
    const { listen, parentTarget, saved, view } = memoryFixture();
    listen()?.({ source: {}, data: { rakazoScreenViewRestore: saved } });
    expect(view.restore).not.toHaveBeenCalled();
    listen()?.({ source: parentTarget, data: { rakazoScreenViewRestore: saved } });
    expect(view.restore).toHaveBeenCalledWith(saved);
  });

  it("does nothing on a page with no parent", () => {
    const view = { snapshot: vi.fn(), restore: vi.fn() };
    const top = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
    const memory = attachViewMemory(view, { windowTarget: top, parentTarget: top });
    memory.changed();
    vi.advanceTimersByTime(1000);
    expect(view.snapshot).not.toHaveBeenCalled();
    expect(top.addEventListener).not.toHaveBeenCalled();
  });
});

describe("attachHostBar", () => {
  function barFixture(
    innerWidth = 412,
    innerHeight = 390,
    visualHeight?: number,
    buttons?: string[],
  ) {
    const props = new Map<string, string>();
    const attributes = new Map<string, string>();
    const root = {
      style: { setProperty: (name: string, value: string) => props.set(name, value) },
      setAttribute: (name: string, value: string) => attributes.set(name, value),
      removeAttribute: (name: string) => attributes.delete(name),
    };
    const listeners = new Map<string, (event?: unknown) => void>();
    const listenerOptions = new Map<string, unknown>();
    const parent = { postMessage: vi.fn() };
    // The browser's own bars and the phone keyboard leave less in view than the layout's height.
    const visualViewport =
      visualHeight === undefined
        ? undefined
        : {
            height: visualHeight,
            addEventListener: (type: string, listener: () => void) =>
              listeners.set(`visual-${type}`, listener),
            removeEventListener: (type: string) => listeners.delete(`visual-${type}`),
          };
    const win = {
      parent,
      innerWidth,
      innerHeight,
      visualViewport,
      addEventListener: (type: string, listener: (event?: unknown) => void, options?: unknown) => {
        listeners.set(type, listener);
        listenerOptions.set(type, options);
      },
      removeEventListener: (type: string) => listeners.delete(type),
    };
    const onZoom = vi.fn();
    const onAction = vi.fn();
    const bar = attachHostBar(root, { windowTarget: win, buttons, onZoom, onAction });
    const send = (data: unknown, source: unknown = parent) =>
      listeners.get("message")?.({ source, data });
    const resize = (width: number, height = win.innerHeight) => {
      win.innerWidth = width;
      win.innerHeight = height;
      listeners.get("resize")?.();
    };
    const resizeVisible = (height: number) => {
      if (visualViewport) visualViewport.height = height;
      listeners.get("visual-resize")?.();
    };
    /** The buttons in the app's More, as the page marks them for its own rules. */
    const moved = () => attributes.get("data-host-bar-moved")?.split(" ") ?? [];
    return {
      attributes,
      bar,
      listenerOptions,
      listeners,
      moved,
      onAction,
      onZoom,
      parent,
      props,
      resize,
      resizeVisible,
      send,
      stop: bar.detach,
    };
  }

  it("tells the app it can lay itself out under the bar, and in the column with a mouse", () => {
    const { parent } = barFixture();
    // The boolean stays as older apps read it. The column is said apart, since a page from
    // before it says only the first.
    expect(parent.postMessage).toHaveBeenCalledWith(
      { rakazoHostBarSupported: true, rakazoHostBarDesktop: true },
      "*",
    );
  });

  describe("the page's buttons before the app says where they go", () => {
    const pending = (attributes: Map<string, string>) => attributes.has("data-host-bar-pending");

    it("keeps them out of sight until the column arrives, then shows them in it at once", () => {
      const { attributes, send } = barFixture();
      expect(pending(attributes)).toBe(true);
      send({ rakazoHostBar: { side: "right", width: 48, top: 88, bottom: 48, desktop: true } });
      expect(attributes.get("data-host-bar")).toBe("right");
      expect(attributes.has("data-host-bar-desktop")).toBe(true);
      expect(pending(attributes)).toBe(false);
    });

    it("shows them as the page's own box when the app says there is no bar", () => {
      const { attributes, send } = barFixture();
      send({ rakazoHostBar: { left: 0, right: 0, height: 0 } });
      expect(attributes.has("data-host-bar")).toBe(false);
      expect(pending(attributes)).toBe(false);
    });

    it("shows them after a short wait in an app that never says", () => {
      vi.useFakeTimers();
      try {
        const { attributes } = barFixture();
        vi.advanceTimersByTime(1499);
        expect(pending(attributes)).toBe(true);
        vi.advanceTimersByTime(1);
        expect(pending(attributes)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("waits for nothing in a page that is not in a frame", () => {
      const attributes = new Map<string, string>();
      const own = { addEventListener: vi.fn(), removeEventListener: vi.fn() } as never;
      attachHostBar(
        { setAttribute: (name: string, value: string) => attributes.set(name, value) },
        { windowTarget: own, parentTarget: own },
      );
      expect(pending(attributes)).toBe(false);
    });

    it("hides them in the embed only by look, so they still measure and the screen takes input", () => {
      const embed = readFileSync(
        path.resolve(import.meta.dirname, "../../computer/embed.html"),
        "utf8",
      );
      expect(embed).toMatch(
        /html\[data-host-bar-pending\] #remote-dock \{\s*visibility: hidden;\s*\}/,
      );
      expect(embed).not.toMatch(/data-host-bar-pending\][^{]*#(stage|screen)\b/);
    });

    it("lets them show when it is taken down", () => {
      const { attributes, stop } = barFixture();
      stop();
      expect(pending(attributes)).toBe(false);
    });
  });

  describe("a mouse on a touchscreen laptop", () => {
    const told = (parent: { postMessage: { mock: { calls: unknown[][] } } }) =>
      parent.postMessage.mock.calls.filter(
        ([data]) => (data as { rakazoPointerMouse?: unknown }).rakazoPointerMouse,
      );
    const pointer = (pointerType: string, type = "pointermove", buttons = 0) => ({
      type,
      pointerType,
      buttons,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });

    it("tells the app once, at the first mouse or touchpad move with no button held", () => {
      const { listeners, parent } = barFixture();
      listeners.get("pointermove")?.(pointer("mouse"));
      listeners.get("pointerup")?.(pointer("mouse", "pointerup"));
      expect(told(parent)).toEqual([[{ rakazoPointerMouse: true }, "*"]]);
      // Once told, the page stops watching.
      expect(listeners.has("pointermove")).toBe(false);
      expect(listeners.has("pointerup")).toBe(false);
    });

    it("waits for a press to end, so the app's new layout never splits it into a drag", () => {
      const { listeners, parent } = barFixture();
      // A press is never watched at all.
      expect(listeners.has("pointerdown")).toBe(false);
      // A move with a button held is part of the press, or a drag.
      listeners.get("pointermove")?.(pointer("mouse", "pointermove", 1));
      expect(told(parent)).toEqual([]);
      listeners.get("pointerup")?.(pointer("mouse", "pointerup"));
      expect(told(parent)).toHaveLength(1);
    });

    it("never tells it for a finger or a pen", () => {
      const { listeners, parent } = barFixture();
      for (const type of ["pointermove", "pointerup"]) {
        listeners.get(type)?.(pointer("touch", type));
        listeners.get(type)?.(pointer("pen", type));
      }
      expect(told(parent)).toEqual([]);
      expect(listeners.has("pointermove")).toBe(true);
      expect(listeners.has("pointerup")).toBe(true);
    });

    it("only watches, ahead of the screen's own handlers, and changes nothing", () => {
      const { listenerOptions, listeners } = barFixture();
      for (const type of ["pointermove", "pointerup"]) {
        expect(listenerOptions.get(type)).toEqual({ capture: true, passive: true });
      }
      const press = pointer("touch", "pointerup");
      const move = pointer("mouse", "pointermove", 1);
      const lift = pointer("mouse", "pointerup");
      listeners.get("pointerup")?.(press);
      listeners.get("pointermove")?.(move);
      listeners.get("pointerup")?.(lift);
      for (const event of [press, move, lift]) {
        expect(event.preventDefault).not.toHaveBeenCalled();
        expect(event.stopPropagation).not.toHaveBeenCalled();
      }
    });
  });

  it("moves Scroll settings, then Help, Fit and Touch mode into More as the row narrows", () => {
    const { attributes, moved, resize, send } = barFixture(390);
    send({ rakazoHostBar: { left: 100, right: 40, height: 48 } });
    // 390 - 100 - 40 - 4 = 246 px: room for all six, 6 * 30 = 180 px.
    expect(moved()).toEqual([]);
    expect(attributes.has("data-host-bar-moved")).toBe(false);
    resize(360);
    expect(moved()).toEqual([]);
    // 330 - 100 - 40 - 4 = 186 px: still room for all six.
    resize(330);
    expect(moved()).toEqual([]);
    // 320 - 100 - 40 - 4 = 176 px: five fit.
    resize(320);
    expect(moved()).toEqual(["scroll"]);
    // Skip and I'm done take more of a 320 px phone: 136 px, room for four.
    send({ rakazoHostBar: { left: 140, right: 40, height: 48 } });
    expect(moved()).toEqual(["scroll", "help"]);
    // 119 px: three.
    send({ rakazoHostBar: { left: 157, right: 40, height: 48 } });
    expect(moved()).toEqual(["scroll", "help", "fit"]);
    // The keyboard and Keys stay, however little room is left.
    send({ rakazoHostBar: { left: 200, right: 40, height: 48 } });
    expect(moved()).toEqual(["scroll", "help", "fit", "touch"]);
    send({ rakazoHostBar: { left: 280, right: 40, height: 48 } });
    expect(moved()).toEqual(["scroll", "help", "fit", "touch"]);
    resize(412);
    send({ rakazoHostBar: { left: 100, right: 40, height: 48 } });
    expect(moved()).toEqual([]);
    resize(320);
    send({ rakazoHostBar: { left: 0, right: 0, height: 0 } });
    expect(attributes.has("data-host-bar-moved")).toBe(false);
  });

  it("zooms when the app's More asks, only for the app and only in or out", () => {
    const { onZoom, send } = barFixture();
    send({ rakazoHostBarZoom: "in" });
    send({ rakazoHostBarZoom: "out" });
    send({ rakazoHostBarZoom: "in" }, {});
    send({ rakazoHostBarZoom: "sideways" });
    send({ rakazoHostBarZoom: 2 });
    expect(onZoom.mock.calls).toEqual([["in"], ["out"]]);
  });

  it("tells the app whether zoom works, once per change", () => {
    const { bar, parent } = barFixture();
    parent.postMessage.mockClear();
    bar.setZoomable(true);
    bar.setZoomable(true);
    bar.setZoomable(false);
    expect(parent.postMessage.mock.calls).toEqual([
      [{ rakazoHostBarZoomable: true }, "*"],
      [{ rakazoHostBarZoomable: false }, "*"],
    ]);
  });

  it("lays the page out under the app's bar once the app says how much room it takes", () => {
    const { attributes, props, send } = barFixture();
    send({ rakazoHostBar: { side: "top", left: 120, right: 44, height: 48 } });
    expect(attributes.get("data-host-bar")).toBe("top");
    expect(Object.fromEntries(props)).toEqual({
      "--host-bar-left": "120px",
      "--host-bar-right": "44px",
      "--host-bar-height": "48px",
      "--host-bar-width": "0px",
      "--host-bar-top": "0px",
      "--host-bar-bottom": "0px",
      "--host-bar-columns": "1",
    });
  });

  it("lays the page out beside the app's rail in landscape, and back under the bar", () => {
    const { attributes, moved, props, resize, send } = barFixture(320);
    send({ rakazoHostBar: { side: "top", left: 140, right: 40, height: 48 } });
    expect(moved()).toEqual(["scroll", "help"]);
    send({ rakazoHostBar: { side: "right", width: 48, top: 92 } });
    expect(attributes.get("data-host-bar")).toBe("right");
    expect(Object.fromEntries(props)).toEqual({
      "--host-bar-left": "0px",
      "--host-bar-right": "0px",
      "--host-bar-height": "0px",
      "--host-bar-width": "48px",
      "--host-bar-top": "92px",
      "--host-bar-bottom": "0px",
      "--host-bar-columns": "1",
    });
    // The rail's column goes by the height, whatever the width.
    expect(moved()).toEqual([]);
    resize(300);
    expect(moved()).toEqual([]);
    send({ rakazoHostBar: { side: "top", left: 60, right: 40, height: 48 } });
    expect(attributes.get("data-host-bar")).toBe("top");
    expect(props.get("--host-bar-width")).toBe("0px");
    expect(props.get("--host-bar-columns")).toBe("1");
    // 300 - 60 - 40 - 4 = 196 px: room for all six.
    expect(moved()).toEqual([]);
  });

  it("moves the rail's buttons into More by the visible height, keeping its column upright", () => {
    const { attributes, moved, props, resizeVisible, send } = barFixture(844, 390, 390);
    // 390 - 92 - 2 = 296 px under Exit control and More: the column of six, 6 * 44 - 8 = 256 px.
    send({ rakazoHostBar: { side: "right", width: 48, top: 92 } });
    expect(moved()).toEqual([]);
    expect(props.get("--host-bar-columns")).toBe("1");
    resizeVisible(350);
    expect(moved()).toEqual([]);
    // 349 - 94 = 255 px: one short of the sixth.
    resizeVisible(349);
    expect(moved()).toEqual(["scroll"]);
    // A phone's own toolbar leaves 290 px: the keyboard, Keys, Touch mode and Fit.
    resizeVisible(290);
    expect(moved()).toEqual(["scroll", "help"]);
    expect(props.get("--host-bar-columns")).toBe("1");
    // The phone keyboard leaves 150 px: only the keyboard under them, so Keys starts a column to
    // the left, from the top, and everything else is in More.
    resizeVisible(150);
    expect(moved()).toEqual(["scroll", "help", "fit", "touch"]);
    expect(props.get("--host-bar-columns")).toBe("2");
    // Far shorter still, each column holds one.
    resizeVisible(80);
    expect(props.get("--host-bar-columns")).toBe("3");
    resizeVisible(390);
    expect(moved()).toEqual([]);
    expect(props.get("--host-bar-columns")).toBe("1");
    expect(attributes.get("data-host-bar")).toBe("right");
  });

  it("makes room for Skip and I'm done, which reach further down the rail", () => {
    const { moved, props, resizeVisible, send } = barFixture(844, 390, 390);
    // Three icons: 6 + 3 * 36 + 2 * 8 + 6 = 136 px.
    send({ rakazoHostBar: { side: "right", width: 48, top: 136 } });
    expect(moved()).toEqual(["scroll"]);
    resizeVisible(290);
    expect(moved()).toEqual(["scroll", "help", "fit"]);
    expect(props.get("--host-bar-columns")).toBe("1");
    // Nothing fits under them: the keyboard and Keys go in a column of their own.
    resizeVisible(150);
    expect(moved()).toEqual(["scroll", "help", "fit", "touch"]);
    expect(props.get("--host-bar-columns")).toBe("2");
  });

  it("goes by the layout's height without a visual viewport, and back to the row in portrait", () => {
    const { moved, props, resize, send } = barFixture(844, 390);
    send({ rakazoHostBar: { side: "right", width: 48, top: 92 } });
    expect(moved()).toEqual([]);
    resize(844, 150);
    expect(moved()).toEqual(["scroll", "help", "fit", "touch"]);
    expect(props.get("--host-bar-columns")).toBe("2");
    resize(390, 844);
    send({ rakazoHostBar: { side: "top", left: 100, right: 40, height: 48 } });
    expect(moved()).toEqual([]);
    expect(props.get("--host-bar-columns")).toBe("1");
  });

  it("tells the app which buttons are in More and which of those are on, only on a change", () => {
    const { bar, parent, resize, send } = barFixture(390);
    const reports = () =>
      parent.postMessage.mock.calls
        .map(([data]) => (data as { rakazoHostBarMoved?: unknown }).rakazoHostBarMoved)
        .filter(Boolean);
    bar.setPressed(["touch"]);
    send({ rakazoHostBar: { left: 100, right: 40, height: 48 } });
    resize(380);
    // Nothing is in More, so Touch mode being on is not news.
    expect(reports()).toEqual([{ buttons: [], pressed: [], columns: 1 }]);
    resize(320);
    expect(reports()).toEqual([
      { buttons: [], pressed: [], columns: 1 },
      { buttons: ["scroll"], pressed: [], columns: 1 },
    ]);
    send({ rakazoHostBar: { left: 157, right: 40, height: 48 } });
    expect(reports().at(-1)).toEqual({
      buttons: ["scroll", "help", "fit"],
      pressed: [],
      columns: 1,
    });
    bar.setPressed(["help", "touch"]);
    expect(reports().at(-1)).toEqual({
      buttons: ["scroll", "help", "fit"],
      pressed: ["help"],
      columns: 1,
    });
    bar.setPressed(["help", "touch"]);
    send({ rakazoHostBar: { left: 157, right: 40, height: 48 } });
    expect(reports()).toHaveLength(4);
    send({ rakazoHostBar: { left: 200, right: 40, height: 48 } });
    expect(reports().at(-1)).toEqual({
      buttons: ["scroll", "help", "fit", "touch"],
      pressed: ["help", "touch"],
      columns: 1,
    });
    // The bar going away brings every button back.
    send({ rakazoHostBar: { left: 0, right: 0, height: 0 } });
    expect(reports().at(-1)).toEqual({ buttons: [], pressed: [], columns: 1 });
    expect(reports()).toHaveLength(6);
  });

  it("tells the app how many columns the rail has, so its notices stay beside them", () => {
    const { parent, resizeVisible, send } = barFixture(844, 390, 290);
    const last = () =>
      parent.postMessage.mock.calls
        .map(([data]) => (data as { rakazoHostBarMoved?: unknown }).rakazoHostBarMoved)
        .filter(Boolean)
        .at(-1);
    send({ rakazoHostBar: { side: "right", width: 48, top: 92 } });
    expect(last()).toEqual({ buttons: ["scroll", "help"], pressed: [], columns: 1 });
    resizeVisible(150);
    expect(last()).toEqual({
      buttons: ["scroll", "help", "fit", "touch"],
      pressed: [],
      columns: 2,
    });
  });

  it("keeps More's rows while it is open, so the keyboard going down moves none of them", () => {
    const { moved, parent, props, resizeVisible, send } = barFixture(844, 390, 150);
    send({ rakazoHostBar: { side: "right", width: 48, top: 92 } });
    expect(moved()).toEqual(["scroll", "help", "fit", "touch"]);
    send({ rakazoHostBarMoreOpen: true });
    // Opening More took the phone keyboard down: the room comes back, but the rows stay.
    resizeVisible(290);
    expect(moved()).toEqual(["scroll", "help", "fit", "touch"]);
    expect(props.get("--host-bar-columns")).toBe("1");
    // Only the app around the frame can hold them.
    send({ rakazoHostBarMoreOpen: false }, {});
    expect(moved()).toEqual(["scroll", "help", "fit", "touch"]);
    // Closed, the buttons with room go back to the rail.
    parent.postMessage.mockClear();
    send({ rakazoHostBarMoreOpen: false });
    expect(moved()).toEqual(["scroll", "help"]);
    expect(parent.postMessage).toHaveBeenCalledWith(
      { rakazoHostBarMoved: { buttons: ["scroll", "help"], pressed: [], columns: 1 } },
      "*",
    );
    // Less room while it is open still moves more into it.
    send({ rakazoHostBarMoreOpen: true });
    resizeVisible(150);
    expect(moved()).toEqual(["scroll", "help", "fit", "touch"]);
    send({ rakazoHostBarMoreOpen: "yes" });
    resizeVisible(290);
    expect(moved()).toEqual(["scroll", "help", "fit", "touch"]);
  });

  it("does a button's action for the app's More, only for the app and only once it is there", () => {
    const { onAction, send } = barFixture(320);
    send({ rakazoHostBar: { left: 140, right: 40, height: 48 } });
    send({ rakazoHostBarAction: "scroll" });
    send({ rakazoHostBarAction: "help" });
    // Still in the bar, so pressed there.
    send({ rakazoHostBarAction: "fit" });
    send({ rakazoHostBarAction: "keys" });
    send({ rakazoHostBarAction: "scroll" }, {});
    send({ rakazoHostBarAction: 3 });
    expect(onAction.mock.calls).toEqual([["scroll"], ["help"]]);
    send({ rakazoHostBar: { left: 200, right: 40, height: 48 } });
    send({ rakazoHostBarAction: "touch" });
    expect(onAction).toHaveBeenLastCalledWith("touch");
    send({ rakazoHostBar: { left: 0, right: 0, height: 0 } });
    onAction.mockClear();
    send({ rakazoHostBarAction: "scroll" });
    expect(onAction).not.toHaveBeenCalled();
  });

  it("turns a rail with no width off, and keeps a bad top at the rail's start", () => {
    const { attributes, props, send } = barFixture();
    send({ rakazoHostBar: { side: "right", width: 48, top: Number.NaN } });
    expect(props.get("--host-bar-top")).toBe("0px");
    send({ rakazoHostBar: { side: "right", width: 0, top: 92 } });
    expect(attributes.has("data-host-bar")).toBe(false);
  });

  it("listens only to the app around the frame", () => {
    const { attributes, send } = barFixture();
    send({ rakazoHostBar: { left: 1, right: 1, height: 48 } }, {});
    send({ rakazoHostBar: { side: "right", width: 48, top: 92 } }, {});
    expect(attributes.has("data-host-bar")).toBe(false);
  });

  it("ignores other messages and bad numbers, and a bar with no height turns it off", () => {
    const { attributes, props, send } = barFixture();
    send({ rakazoScreenFocus: true });
    expect(attributes.has("data-host-bar")).toBe(false);
    send({ rakazoHostBar: { left: Number.NaN, right: -5, height: 48 } });
    expect(props.get("--host-bar-left")).toBe("0px");
    expect(props.get("--host-bar-right")).toBe("0px");
    send({ rakazoHostBar: { left: 0, right: 0, height: 0 } });
    expect(attributes.has("data-host-bar")).toBe(false);
  });

  it("does nothing on a page with no parent, and stops when asked", () => {
    const own = { addEventListener: vi.fn() } as { addEventListener: () => void; parent?: unknown };
    own.parent = own;
    const alone = attachHostBar({}, { windowTarget: own });
    alone.setZoomable(false);
    alone.setPressed(["touch"]);
    expect(own.addEventListener).not.toHaveBeenCalled();
    const { attributes, listeners, onZoom, send, stop } = barFixture(412, 390, 390);
    stop();
    send({ rakazoHostBar: { left: 1, right: 1, height: 48 } });
    send({ rakazoHostBarZoom: "in" });
    expect(attributes.has("data-host-bar")).toBe(false);
    expect(onZoom).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  describe("the column with a mouse", () => {
    const column = { side: "right", width: 48, top: 92, bottom: 48, desktop: true };
    // The page's own buttons with a mouse: Keys and Fit, beside zoom in and out.
    const desktopFixture = () => barFixture(1280, 700, undefined, ["keys", "fit"]);
    const reports = (parent: { postMessage: { mock: { calls: unknown[][] } } }) =>
      parent.postMessage.mock.calls
        .map(([data]) => (data as { rakazoHostBarMoved?: unknown }).rakazoHostBarMoved)
        .filter(Boolean);

    it("lays the page out beside the dark column, Hide controls at its foot", () => {
      const { attributes, moved, props, send } = desktopFixture();
      send({ rakazoHostBar: column });
      expect(attributes.get("data-host-bar")).toBe("right");
      expect(attributes.has("data-host-bar-desktop")).toBe(true);
      expect(attributes.has("data-host-bar-hidden")).toBe(false);
      expect(props.get("--host-bar-width")).toBe("48px");
      expect(props.get("--host-bar-top")).toBe("92px");
      expect(props.get("--host-bar-bottom")).toBe("48px");
      expect(moved()).toEqual([]);
      // A phone's bar after it is not dark.
      send({ rakazoHostBar: { side: "right", width: 48, top: 92 } });
      expect(attributes.has("data-host-bar-desktop")).toBe(false);
      expect(props.get("--host-bar-bottom")).toBe("0px");
    });

    it("moves Keys, then Zoom out, Fit and Zoom in into More from the column's foot up", () => {
      const { moved, parent, props, resize, send } = desktopFixture();
      // 310 - 92 - 48 - 2 = 168 px between the app's controls: Zoom in, Fit, Zoom out and Keys.
      resize(1280, 310);
      send({ rakazoHostBar: column });
      expect(moved()).toEqual([]);
      resize(1280, 309);
      expect(moved()).toEqual(["keys"]);
      resize(1280, 265);
      expect(moved()).toEqual(["keys", "zoom-out"]);
      resize(1280, 221);
      expect(moved()).toEqual(["keys", "zoom-out", "fit"]);
      // Nothing has to stay, so the column never grows another.
      resize(1280, 100);
      expect(moved()).toEqual(["keys", "zoom-out", "fit", "zoom-in"]);
      expect(props.get("--host-bar-columns")).toBe("1");
      expect(reports(parent).at(-1)).toEqual({
        buttons: ["keys", "zoom-out", "fit", "zoom-in"],
        pressed: [],
        columns: 1,
      });
    });

    it("does the moved buttons' actions for the app's More, Keys and zoom among them", () => {
      const { bar, onAction, parent, resize, send } = desktopFixture();
      send({ rakazoHostBar: column });
      send({ rakazoHostBarAction: "keys" });
      expect(onAction).not.toHaveBeenCalled();
      resize(1280, 100);
      bar.setPressed(["keys"]);
      expect(reports(parent).at(-1)).toMatchObject({ pressed: ["keys"] });
      for (const name of ["keys", "zoom-in", "zoom-out", "fit"]) {
        send({ rakazoHostBarAction: name });
      }
      expect(onAction.mock.calls).toEqual([["keys"], ["zoom-in"], ["zoom-out"], ["fit"]]);
    });

    it("keeps a touchscreen's own buttons in the column, zoom in and out with them", () => {
      const { moved, resize, send } = barFixture(1280, 700);
      // Eight buttons: 8 * 44 - 8 = 344 px.
      resize(1280, 92 + 48 + 2 + 344);
      send({ rakazoHostBar: column });
      expect(moved()).toEqual([]);
      resize(1280, 92 + 48 + 2 + 343);
      expect(moved()).toEqual(["help"]);
      resize(1280, 100);
      expect(moved()).toEqual(["help", "touch", "scroll", "keys", "zoom-out", "fit", "zoom-in"]);
    });

    it("hides every button and takes the full width while the column is hidden", () => {
      const { attributes, moved, onAction, parent, props, resize, send } = desktopFixture();
      resize(1280, 100);
      send({ rakazoHostBar: column });
      expect(moved()).toEqual(["keys", "zoom-out", "fit", "zoom-in"]);
      send({ rakazoHostBar: { side: "right", width: 0, top: 0, desktop: true, hidden: true } });
      // Still laid out for the column, so the page never brings back its own box of buttons.
      expect(attributes.get("data-host-bar")).toBe("right");
      expect(attributes.has("data-host-bar-hidden")).toBe(true);
      expect(attributes.has("data-host-bar-desktop")).toBe(true);
      expect(props.get("--host-bar-width")).toBe("0px");
      expect(props.get("--host-bar-top")).toBe("0px");
      expect(props.get("--host-bar-bottom")).toBe("0px");
      expect(moved()).toEqual([]);
      expect(reports(parent).at(-1)).toEqual({ buttons: [], pressed: [], columns: 1 });
      send({ rakazoHostBarAction: "keys" });
      expect(onAction).not.toHaveBeenCalled();
      send({ rakazoHostBar: column });
      expect(attributes.has("data-host-bar-hidden")).toBe(false);
      expect(props.get("--host-bar-width")).toBe("48px");
      expect(moved()).toEqual(["keys", "zoom-out", "fit", "zoom-in"]);
      // The column going away turns it all off.
      send({ rakazoHostBar: { left: 0, right: 0, height: 0 } });
      for (const name of ["data-host-bar", "data-host-bar-desktop", "data-host-bar-hidden"]) {
        expect(attributes.has(name)).toBe(false);
      }
    });
  });
});

describe("computer image packaging", () => {
  it("ships the connection module with the embed", () => {
    const root = path.resolve(import.meta.dirname, "../../computer");
    expect(readFileSync(path.join(root, "Dockerfile"), "utf8")).toMatch(/remote-connection\.js/);
    expect(readFileSync(path.join(root, "start.sh"), "utf8")).toMatch(/remote-connection\.js/);
    expect(COMPUTER_IMAGE_CONTEXT_FILES).toContain("remote-connection.js");
  });
});
