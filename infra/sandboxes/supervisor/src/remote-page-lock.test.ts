import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  attachMouseEdgePan,
  attachPageLock,
  attachPreviewGestures,
} from "../../computer/remote-trackpad.js";

/** A minimal event target whose listeners the test can fire directly. */
class Hub {
  listeners = new Map<string, Set<(event: never) => void>>();
  addEventListener(type: string, listener: (event: never) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)?.add(listener);
  }
  removeEventListener(type: string, listener: (event: never) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  fire(type: string, event: unknown = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event as never);
  }
  get listenerCount() {
    return [...this.listeners.values()].reduce((total, set) => total + set.size, 0);
  }
}

function cancelableEvent(extra: object = {}) {
  return {
    cancelable: true,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    ...extra,
  };
}

describe("attachPageLock", () => {
  function lockFixture() {
    const windowTarget = Object.assign(new Hub(), {
      scrollX: 0,
      scrollY: 0,
      scrollTo: vi.fn(),
      visualViewport: new Hub(),
    });
    const documentTarget = Object.assign(new Hub(), {
      defaultView: windowTarget,
      body: { scrollTop: 0, scrollLeft: 0 },
    });
    return { documentTarget, windowTarget, release: attachPageLock(documentTarget) };
  }

  it("cancels the wheel so it never scrolls or zooms the page", () => {
    const { documentTarget, release } = lockFixture();
    const event = cancelableEvent();
    documentTarget.fire("wheel", event);
    expect(event.defaultPrevented).toBe(true);
    release();
  });

  it("R21: lets a touch scroll a panel that overflows, and nothing else", () => {
    const { documentTarget, release } = lockFixture();
    const panel = { scrollHeight: 400, clientHeight: 200 };
    const key = { closest: (selector: string) => (selector.includes("scrolls") ? panel : null) };
    const scroll = cancelableEvent({ type: "touchmove", target: key, touches: [{}] });
    documentTarget.fire("touchmove", scroll);
    expect(scroll.defaultPrevented).toBe(false);

    const wheel = cancelableEvent({ type: "wheel", target: key });
    documentTarget.fire("wheel", wheel);
    expect(wheel.defaultPrevented).toBe(false);

    const pinch = cancelableEvent({ type: "touchmove", target: key, touches: [{}, {}] });
    documentTarget.fire("touchmove", pinch);
    expect(pinch.defaultPrevented).toBe(true);

    const gesture = cancelableEvent({ type: "gesturestart", target: key });
    documentTarget.fire("gesturestart", gesture);
    expect(gesture.defaultPrevented).toBe(true);

    panel.scrollHeight = 200;
    const nothingToScroll = cancelableEvent({
      type: "touchmove",
      target: key,
      touches: [{}],
    });
    documentTarget.fire("touchmove", nothingToScroll);
    expect(nothingToScroll.defaultPrevented).toBe(true);
    release();
  });

  it("lets a finger drag a slider, and nothing else on it", () => {
    const { documentTarget, release } = lockFixture();
    const slider = {};
    const thumb = {
      closest: (selector: string) => (selector === 'input[type="range"]' ? slider : null),
    };
    const drag = cancelableEvent({ type: "touchmove", target: thumb, touches: [{}] });
    documentTarget.fire("touchmove", drag);
    expect(drag.defaultPrevented).toBe(false);
    const wheel = cancelableEvent({ type: "wheel", target: thumb });
    documentTarget.fire("wheel", wheel);
    expect(wheel.defaultPrevented).toBe(true);
    const gesture = cancelableEvent({ type: "gesturestart", target: thumb });
    documentTarget.fire("gesturestart", gesture);
    expect(gesture.defaultPrevented).toBe(true);
    release();
  });

  it("leaves an event alone when the browser says it cannot be cancelled", () => {
    const { documentTarget, release } = lockFixture();
    const event = cancelableEvent({ cancelable: false });
    documentTarget.fire("touchmove", event);
    expect(event.defaultPrevented).toBe(false);
    release();
  });

  it("returns the layout viewport to the origin when iOS moves it", () => {
    const { documentTarget, release, windowTarget } = lockFixture();
    windowTarget.scrollY = 120;
    windowTarget.fire("scroll");
    expect(windowTarget.scrollTo).toHaveBeenCalledWith(0, 0);
    windowTarget.scrollTo.mockClear();
    windowTarget.scrollY = 0;
    windowTarget.scrollX = 12;
    windowTarget.visualViewport.fire("scroll");
    expect(windowTarget.scrollTo).toHaveBeenCalledWith(0, 0);
    windowTarget.scrollX = 0;
    documentTarget.body.scrollTop = 30;
    windowTarget.visualViewport.fire("resize");
    expect(documentTarget.body.scrollTop).toBe(0);
    release();
  });

  it("does not touch a page that is already at the origin", () => {
    const { release, windowTarget } = lockFixture();
    windowTarget.fire("scroll");
    expect(windowTarget.scrollTo).not.toHaveBeenCalled();
    release();
  });

  it("removes every listener on release", () => {
    const { documentTarget, release, windowTarget } = lockFixture();
    release();
    expect(documentTarget.listenerCount).toBe(0);
    expect(windowTarget.listenerCount).toBe(0);
    expect(windowTarget.visualViewport.listenerCount).toBe(0);
  });
});

describe("attachMouseEdgePan", () => {
  function edgeFixture(zoomed: boolean, moved = false) {
    const stage = { contains: (target: unknown) => target === onStage };
    const onStage = {};
    const view = { isZoomed: () => zoomed, isMoved: () => moved, keepVisible: vi.fn() };
    const documentTarget = new Hub();
    const detach = attachMouseEdgePan({ view, stage, documentTarget });
    return { detach, documentTarget, onStage, view };
  }

  it("pans a zoomed view when a real mouse nears a stage edge", () => {
    const { documentTarget, onStage, view } = edgeFixture(true);
    documentTarget.fire("mousemove", {
      isTrusted: true,
      target: onStage,
      clientX: 385,
      clientY: 200,
    });
    expect(view.keepVisible).toHaveBeenCalledWith(385, 200, 24);
  });

  it("lets a real mouse reach a fitted view the person moved off center", () => {
    const { documentTarget, onStage, view } = edgeFixture(false, true);
    documentTarget.fire("mousemove", {
      isTrusted: true,
      target: onStage,
      clientX: 2,
      clientY: 200,
    });
    expect(view.keepVisible).toHaveBeenCalledWith(2, 200, 24);
  });

  it("keeps panning during a drag, when the mouse is over noVNC's capture overlay", () => {
    const { documentTarget, view } = edgeFixture(true);
    documentTarget.fire("mousemove", {
      isTrusted: true,
      target: { id: "noVNC_mouse_capture_elem" },
      clientX: 2,
      clientY: 200,
    });
    expect(view.keepVisible).toHaveBeenCalledWith(2, 200, 24);
  });

  it("ignores synthetic moves, floating controls and an unzoomed view", () => {
    const zoomed = edgeFixture(true);
    zoomed.documentTarget.fire("mousemove", {
      isTrusted: false,
      target: zoomed.onStage,
      clientX: 385,
      clientY: 200,
    });
    zoomed.documentTarget.fire("mousemove", {
      isTrusted: true,
      target: { id: "mobile-trackpad" },
      clientX: 385,
      clientY: 200,
    });
    expect(zoomed.view.keepVisible).not.toHaveBeenCalled();
    const atFit = edgeFixture(false);
    atFit.documentTarget.fire("mousemove", {
      isTrusted: true,
      target: atFit.onStage,
      clientX: 385,
      clientY: 200,
    });
    expect(atFit.view.keepVisible).not.toHaveBeenCalled();
  });

  it("stops on detach", () => {
    const { detach, documentTarget, onStage, view } = edgeFixture(true);
    detach();
    documentTarget.fire("mousemove", {
      isTrusted: true,
      target: onStage,
      clientX: 385,
      clientY: 200,
    });
    expect(view.keepVisible).not.toHaveBeenCalled();
    expect(documentTarget.listenerCount).toBe(0);
  });
});

describe("embed page wiring", () => {
  const embed = readFileSync(
    path.resolve(import.meta.dirname, "../../computer/embed.html"),
    "utf8",
  );

  it("locks scrolling only for a controlling session", () => {
    expect(embed).toMatch(
      /html\[data-remote-control\],\s*html\[data-remote-control\] body,\s*html\[data-remote-control\] #stage\s*\{\s*touch-action: none;\s*overscroll-behavior: none;/,
    );
    expect(embed).toMatch(/if \(!rfb\.viewOnly\) \{\s*root\.setAttribute\("data-remote-control"/);
  });

  it("lets only a phone watching without control zoom and pan", () => {
    expect(embed).toMatch(
      /if \(rfb\.viewOnly && isTouchBrowser\(\)\) \{\s*root\.setAttribute\("data-remote-preview"/,
    );
    expect(embed).toContain("attachPreviewGestures({ stage, view })");
    expect(embed).toMatch(/html\[data-remote-preview\] #stage \{\s*background: rgb\(40, 40, 40\);/);
  });

  it("copies to the host clipboard only for a controlling session", () => {
    const control = embed.indexOf('root.setAttribute("data-remote-control"');
    expect(embed.indexOf("attachRemoteClipboardCopy(rfb)")).toBeGreaterThan(control);
  });

  it("attaches the trackpad after the keyboard bridge, so a redraw sees the updated stage", () => {
    const keyboard = embed.indexOf("attachMobileKeyboard(rfb");
    expect(keyboard).toBeGreaterThan(-1);
    expect(embed.indexOf("attachRemoteTrackpad(rfb")).toBeGreaterThan(keyboard);
  });
});

describe("attachPreviewGestures", () => {
  type Listener = (event: object) => void;

  function previewFixture() {
    const listeners = new Map<string, Listener>();
    const inside = {};
    const stage = {
      contains: (node: unknown) => node === inside,
      addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    const view = { zoomAt: vi.fn(), panBy: vi.fn(), fit: vi.fn() };
    const detach = attachPreviewGestures({ stage, view });
    const fire = (type: string, points: Array<[number, number, number]>) => {
      const event = {
        touches: points.map(([identifier, clientX, clientY]) => ({
          identifier,
          clientX,
          clientY,
          target: inside,
        })),
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      };
      listeners.get(type)?.(event);
      return event;
    };
    return { detach, fire, listeners, view };
  }

  it("pans with one finger and owns the touch", () => {
    const { fire, view } = previewFixture();
    fire("touchstart", [[1, 100, 100]]);
    const move = fire("touchmove", [[1, 120, 130]]);
    expect(view.panBy).toHaveBeenCalledWith(20, 30);
    expect(move.preventDefault).toHaveBeenCalled();
    expect(move.stopPropagation).toHaveBeenCalled();
  });

  it("zooms around the fingers and pans with two", () => {
    const { fire, view } = previewFixture();
    fire("touchstart", [
      [1, 100, 300],
      [2, 200, 300],
    ]);
    fire("touchmove", [
      [1, 90, 310],
      [2, 290, 310],
    ]);
    // A pinch may take the desktop below fit, so it stays under the fingers the whole way.
    expect(view.zoomAt).toHaveBeenCalledWith(2, 150, 300, { belowFit: true });
    expect(view.panBy).toHaveBeenCalledWith(40, 10);
  });

  it("returns to fit on a double tap", () => {
    vi.useFakeTimers();
    const { fire, view } = previewFixture();
    for (let tap = 0; tap < 2; tap += 1) {
      fire("touchstart", [[1, 100, 100]]);
      fire("touchend", []);
      vi.advanceTimersByTime(120);
    }
    expect(view.fit).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it.each([
    ["two cancelled touches", ["touchcancel", "touchcancel"]],
    ["a cancelled touch, then a tap", ["touchcancel", "touchend"]],
    ["a tap, then a cancelled touch", ["touchend", "touchcancel"]],
  ])("keeps the zoom after %s", (_label, ends) => {
    vi.useFakeTimers();
    const { fire, view } = previewFixture();
    for (const end of ends) {
      fire("touchstart", [[1, 100, 100]]);
      fire(end, []);
      vi.advanceTimersByTime(120);
    }
    expect(view.fit).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("returns to fit on a double tap after a cancelled touch", () => {
    vi.useFakeTimers();
    const { fire, view } = previewFixture();
    for (const end of ["touchcancel", "touchend", "touchend"]) {
      fire("touchstart", [[1, 100, 100]]);
      fire(end, []);
      vi.advanceTimersByTime(120);
    }
    expect(view.fit).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it("does not treat a pan as a tap", () => {
    vi.useFakeTimers();
    const { fire, view } = previewFixture();
    for (let swipe = 0; swipe < 2; swipe += 1) {
      fire("touchstart", [[1, 100, 100]]);
      fire("touchmove", [[1, 140, 100]]);
      fire("touchend", []);
      vi.advanceTimersByTime(100);
    }
    expect(view.fit).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("stops listening when detached", () => {
    const { detach, listeners } = previewFixture();
    detach();
    expect(listeners.size).toBe(0);
  });
});
