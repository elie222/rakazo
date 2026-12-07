import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachRemoteDock } from "../../computer/remote-dock.js";
import { createRemoteKeys } from "../../computer/remote-keys.js";
import { COMPUTER_IMAGE_CONTEXT_FILES } from "./computer-image-files.js";

type Listener = (event: { target: FakeElement; preventDefault(): void }) => void;

/** Just enough of an element for the dock: attributes, a tree, and bubbling events. */
class FakeElement {
  hidden = false;
  disabled = false;
  parent: FakeElement | null = null;
  attributes: Map<string, string>;
  children: FakeElement[];
  listeners = new Map<string, Set<Listener>>();
  top = 0;
  bottom = 0;
  clientHeight = 0;
  clientWidth = 0;
  scrollHeight = 0;

  constructor(attributes: Record<string, string> = {}, children: FakeElement[] = []) {
    this.attributes = new Map(Object.entries(attributes));
    this.children = children;
    for (const child of children) child.parent = this;
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  get parentElement() {
    return this.parent;
  }
  getBoundingClientRect() {
    return { top: this.top, bottom: this.bottom };
  }
  matches(selector: string) {
    const [, name, value] = selector.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/) ?? [];
    if (!name || !this.attributes.has(name)) return false;
    return value === undefined || this.attributes.get(name) === value;
  }
  closest(selector: string): FakeElement | null {
    return this.matches(selector) ? this : (this.parent?.closest(selector) ?? null);
  }
  querySelector(selector: string): FakeElement | null {
    for (const child of this.children) {
      const found = child.matches(selector) ? child : child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.children.flatMap((child) => [
      ...(child.matches(selector) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }
  addEventListener(type: string, listener: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)?.add(listener);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }
  /** Fires at this element and bubbles to the root. Returns whether the default was cancelled. */
  fire(type: string) {
    let prevented = false;
    const event = {
      target: this,
      preventDefault() {
        prevented = true;
      },
    };
    for (let at: FakeElement | null = this; at; at = at.parent) {
      for (const listener of [...(at.listeners.get(type) ?? [])]) listener(event);
    }
    return prevented;
  }
  get listenerCount(): number {
    const own = [...this.listeners.values()].reduce((total, set) => total + set.size, 0);
    return this.children.reduce((total, child) => total + child.listenerCount, own);
  }
}

const dockButton = (name: string) => new FakeElement({ "data-dock": name });

const PANEL_KEYS = [
  "Control",
  "Alt",
  "Shift",
  "Super",
  "Escape",
  "Tab",
  "Return",
  "Backspace",
  "Delete",
  "Home",
  "End",
  "F1",
  "F2",
];

function dockFixture(
  options: {
    touch?: boolean;
    nativeKeys?: boolean;
    /** Gives a mouse the Keys panel too, as the page does. */
    keys?: boolean;
    page?: { hasAttribute(name: string): boolean };
  } = {},
) {
  const touch = options.touch ?? true;
  const sent: unknown[][] = [];
  const keys = createRemoteKeys({ sendKey: (...args) => sent.push(args) });
  const stopRepeat = vi.spyOn(keys, "stopRepeat");
  const ctrl = new FakeElement({ "data-key": "Control", "aria-pressed": "false" });
  const otherKeys = PANEL_KEYS.slice(1).map((name) => new FakeElement({ "data-key": name }));
  const panelKeys = new FakeElement({ "data-dock": "keys-panel" }, [ctrl, ...otherKeys]);
  const allKeys = [ctrl, ...otherKeys];
  const shownKeys = () =>
    allKeys.filter((key) => !key.hidden).map((key) => key.getAttribute("data-key"));
  const helpPanel = new FakeElement({ "data-dock": "help-panel" });
  const closeScroll = dockButton("close");
  const scrollPanel = new FakeElement({ "data-dock": "scroll-panel" }, [closeScroll]);
  panelKeys.hidden = true;
  helpPanel.hidden = true;
  scrollPanel.hidden = true;
  const names = [
    "keyboard",
    "keys",
    "scroll",
    "zoom-out",
    "fit",
    "zoom-in",
    "touch",
    "help",
    "hide",
  ];
  const controls = Object.fromEntries(names.map((name) => [name, dockButton(name)]));
  controls.keys?.setAttribute("aria-label", "Keys");
  const bar = new FakeElement({ "data-dock": "bar" }, Object.values(controls));
  const show = dockButton("show");
  show.setAttribute("aria-label", "Show controls");
  show.hidden = true;
  const root = new FakeElement({}, [panelKeys, helpPanel, scrollPanel, bar, show]);
  root.hidden = true;
  if (options.page) {
    Object.assign(root, { ownerDocument: { documentElement: options.page } });
  }

  const view = {
    fit: vi.fn(),
    zoomAt: vi.fn(),
    zoomAtCenter: vi.fn(),
    setCoveredBottom: vi.fn(),
  };
  let trackpadOn = true;
  let mouseControl = false;
  const trackpadListeners = new Set<() => void>();
  const setTrackpad = (on: boolean, byMouse = false) => {
    trackpadOn = on;
    mouseControl = byMouse;
    for (const listener of trackpadListeners) listener();
  };
  const trackpad = {
    isEnabled: () => trackpadOn,
    isDirectTouch: () => !trackpadOn && !mouseControl,
    pointerClient: vi.fn((): { x: number; y: number } | null => ({ x: 120, y: 300 })),
    setEnabled: vi.fn((on: boolean) => setTrackpad(on)),
    suppressTaps: vi.fn(),
    subscribe(listener: () => void) {
      trackpadListeners.add(listener);
      return () => trackpadListeners.delete(listener);
    },
  };
  const onZoomableChange = vi.fn();
  const onPressedChange = vi.fn();
  const dock = attachRemoteDock({
    root,
    view,
    trackpad: touch ? trackpad : null,
    keys: touch || options.keys ? keys : null,
    touch,
    nativeKeys: options.nativeKeys === true,
    onZoomableChange,
    onPressedChange,
  });
  const detach = dock.detach;
  const control = (name: string) => controls[name] as FakeElement;
  const visible = () => names.filter((name) => !control(name).hidden);
  return {
    bar,
    closeScroll,
    control,
    ctrl,
    detach,
    dock,
    helpPanel,
    keys,
    onPressedChange,
    onZoomableChange,
    panelKeys,
    root,
    scrollPanel,
    sent,
    setTrackpad,
    show,
    shownKeys,
    stopRepeat,
    trackpad,
    trackpadListeners,
    view,
    visible,
  };
}

describe("attachRemoteDock", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("collapses to one handle and reopens", () => {
    const { bar, control, root, show } = dockFixture();
    expect(root.hidden).toBe(false);
    expect(bar.hidden).toBe(false);
    expect(show.hidden).toBe(true);
    control("hide").fire("click");
    expect(bar.hidden).toBe(true);
    expect(show.hidden).toBe(false);
    show.fire("click");
    expect(bar.hidden).toBe(false);
    expect(show.hidden).toBe(true);
  });

  it("shows controls hidden at the bottom when the app's top bar takes them, and refits", () => {
    const observed: Array<{ callback: () => void; options: unknown }> = [];
    vi.stubGlobal(
      "MutationObserver",
      class {
        callback: () => void;
        constructor(callback: () => void) {
          this.callback = callback;
        }
        observe(_target: unknown, options: unknown) {
          observed.push({ callback: this.callback, options });
        }
        disconnect() {}
      },
    );
    const attributes = new Set<string>();
    const page = { hasAttribute: (name: string) => attributes.has(name) };
    const { bar, control, show, view } = dockFixture({ page });
    expect(observed[0]?.options).toEqual({
      attributes: true,
      attributeFilter: ["data-host-bar", "data-host-bar-moved", "data-host-bar-hidden"],
    });
    control("hide").fire("click");
    expect(bar.hidden).toBe(true);
    view.setCoveredBottom.mockClear();
    attributes.add("data-host-bar");
    observed[0]?.callback();
    expect(bar.hidden).toBe(false);
    expect(show.hidden).toBe(true);
    expect(view.setCoveredBottom).toHaveBeenCalled();
    // The bar going away only refits; the controls stay where they are.
    attributes.delete("data-host-bar");
    control("hide").fire("click");
    observed[0]?.callback();
    expect(bar.hidden).toBe(true);
  });

  it("closes an open panel when the app's column hides every button", () => {
    const observed: Array<() => void> = [];
    vi.stubGlobal(
      "MutationObserver",
      class {
        constructor(callback: () => void) {
          observed.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    const attributes = new Set(["data-host-bar"]);
    const page = { hasAttribute: (name: string) => attributes.has(name) };
    const { control, panelKeys, stopRepeat } = dockFixture({ touch: false, keys: true, page });
    control("keys").fire("click");
    expect(panelKeys.hidden).toBe(false);
    stopRepeat.mockClear();
    attributes.add("data-host-bar-hidden");
    observed[0]?.();
    expect(panelKeys.hidden).toBe(true);
    expect(control("keys").getAttribute("aria-expanded")).toBe("false");
    expect(stopRepeat).toHaveBeenCalled();
  });

  it("closes an open panel when the app's bar goes away, as when teaching starts", () => {
    const observed: Array<() => void> = [];
    vi.stubGlobal(
      "MutationObserver",
      class {
        constructor(callback: () => void) {
          observed.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    const attributes = new Set(["data-host-bar", "data-host-bar-desktop"]);
    const page = { hasAttribute: (name: string) => attributes.has(name) };
    const { control, onPressedChange, panelKeys, view } = dockFixture({
      touch: false,
      keys: true,
      page,
    });
    control("keys").fire("click");
    expect(panelKeys.hidden).toBe(false);
    // Another change while the bar stays leaves the panel open.
    attributes.add("data-host-bar-moved");
    observed[0]?.();
    expect(panelKeys.hidden).toBe(false);
    view.setCoveredBottom.mockClear();
    // The app gives the room back: the page drops the bar and its marks.
    attributes.clear();
    observed[0]?.();
    expect(panelKeys.hidden).toBe(true);
    expect(control("keys").getAttribute("aria-expanded")).toBe("false");
    expect(onPressedChange).toHaveBeenLastCalledWith([]);
    // Nothing covers the screen any more.
    expect(view.setCoveredBottom).toHaveBeenLastCalledWith(0);
    // Opened again without the bar, the panel stays open as the page changes.
    control("keys").fire("click");
    observed[0]?.();
    expect(panelKeys.hidden).toBe(false);
  });

  it("shows only zoom, fit and hide for a mouse", () => {
    const { visible } = dockFixture({ touch: false });
    expect(visible()).toEqual(["zoom-out", "fit", "zoom-in", "hide"]);
  });

  it("adds Keys for a mouse with the remote keys, and none of the phone's own buttons", () => {
    const { control, panelKeys, sent, visible } = dockFixture({ touch: false, keys: true });
    expect(visible()).toEqual(["keys", "zoom-out", "fit", "zoom-in", "hide"]);
    control("keys").fire("click");
    expect(panelKeys.hidden).toBe(false);
    expect(control("keys").getAttribute("aria-expanded")).toBe("true");
    // The panel's keys are wired by the page; the dock only shows it.
    expect(sent).toEqual([]);
  });

  it("shows every touch control on a phone", () => {
    const { visible } = dockFixture();
    expect(visible()).toEqual([
      "keyboard",
      "keys",
      "scroll",
      "zoom-out",
      "fit",
      "zoom-in",
      "touch",
      "help",
      "hide",
    ]);
  });

  it("omits Keyboard in the native app", () => {
    const { visible } = dockFixture({ nativeKeys: true });
    expect(visible()).not.toContain("keyboard");
    expect(visible()).toContain("keys");
  });

  it("disables zoom controls in direct touch", () => {
    const { control, setTrackpad, view } = dockFixture();
    const zoomControls = ["zoom-out", "fit", "zoom-in"].map(control);
    expect(zoomControls.map((item) => item.disabled)).toEqual([false, false, false]);
    setTrackpad(false);
    expect(zoomControls.map((item) => item.disabled)).toEqual([true, true, true]);
    for (const item of zoomControls) item.fire("click");
    expect(view.zoomAt).not.toHaveBeenCalled();
    expect(view.fit).not.toHaveBeenCalled();
    setTrackpad(true);
    expect(zoomControls.map((item) => item.disabled)).toEqual([false, false, false]);
  });

  it("keeps zoom working around the stage center after a mouse takes over", () => {
    const { control, setTrackpad, trackpad, view } = dockFixture();
    const zoomControls = ["zoom-out", "fit", "zoom-in"].map(control);
    setTrackpad(false, true);
    expect(zoomControls.map((item) => item.disabled)).toEqual([false, false, false]);
    trackpad.pointerClient.mockClear();
    control("zoom-in").fire("click");
    expect(view.zoomAtCenter).toHaveBeenCalledWith(1.5);
    expect(view.zoomAt).not.toHaveBeenCalled();
    expect(trackpad.pointerClient).not.toHaveBeenCalled();
    control("fit").fire("click");
    expect(view.fit).toHaveBeenCalledOnce();
  });

  it("shows every key when the panel fits", () => {
    const { control, root, shownKeys } = dockFixture();
    control("keys").fire("click");
    expect(shownKeys()).toEqual(PANEL_KEYS);
    expect(root.getAttribute("data-keys-compact")).toBeNull();
  });

  it("R21: shows every key in the panel, which scrolls, when it does not fit", () => {
    const { control, panelKeys, root, shownKeys } = dockFixture();
    panelKeys.top = -40;
    root.clientHeight = 114;
    control("keys").fire("click");
    expect(root.getAttribute("data-keys-compact")).toBe("");
    expect(shownKeys()).toEqual(PANEL_KEYS);
  });

  it("R21: the bar steps aside when the panel would have to scroll beside it", () => {
    const { control, panelKeys, root } = dockFixture();
    panelKeys.scrollHeight = 282;
    panelKeys.clientHeight = 54;
    control("keys").fire("click");
    expect(root.getAttribute("data-keys-compact")).toBe("");
  });

  it("U01: closing the panel cancels a press still waiting to start", () => {
    vi.useFakeTimers();
    try {
      const { control, keys, sent } = dockFixture();
      control("keys").fire("click");
      keys.startRepeat("Backspace", { delay: 120 });
      control("keys").fire("click");
      vi.advanceTimersByTime(1500);
      expect(sent).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("U01: a rotation cancels a press still waiting to start", () => {
    vi.useFakeTimers();
    let onResize: () => void = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          onResize = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      const { control, keys, root, sent } = dockFixture();
      root.clientWidth = 390;
      onResize();
      control("keys").fire("click");
      keys.startRepeat("Delete", { delay: 120 });
      root.clientWidth = 844;
      onResize();
      vi.advanceTimersByTime(1500);
      expect(sent).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("U01: a layout move cancels a press still waiting to start", () => {
    vi.useFakeTimers();
    let onResize: () => void = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          onResize = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      const { control, keys, panelKeys, sent } = dockFixture();
      control("keys").fire("click");
      keys.startRepeat("Backspace", { delay: 120 });
      panelKeys.top = -40;
      onResize();
      vi.advanceTimersByTime(1500);
      expect(sent).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a held key when the panel's layout moves it", () => {
    let onResize: () => void = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          onResize = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const { control, panelKeys, root, stopRepeat } = dockFixture();
    control("keys").fire("click");
    stopRepeat.mockClear();
    panelKeys.top = -40;
    root.clientHeight = 114;
    onResize();
    expect(stopRepeat).toHaveBeenCalledOnce();
  });

  it("refits the open panel when the visible area changes, and restores it on close", () => {
    let onResize: () => void = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          onResize = callback;
        }
        observe() {}
        disconnect = disconnect;
      },
    );
    const { control, detach, panelKeys, root } = dockFixture();
    control("keys").fire("click");
    expect(root.getAttribute("data-keys-compact")).toBeNull();
    panelKeys.top = -40;
    root.clientHeight = 114;
    onResize();
    expect(root.getAttribute("data-keys-compact")).toBe("");
    control("keys").fire("click");
    expect(root.getAttribute("data-keys-compact")).toBeNull();
    detach();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("V10: counts the open Keys panel as covered space, and clears it on close", () => {
    const { control, panelKeys, root, view } = dockFixture();
    root.bottom = 844;
    panelKeys.top = 500;
    control("keys").fire("click");
    expect(view.setCoveredBottom).toHaveBeenLastCalledWith(344);
    control("keys").fire("click");
    expect(view.setCoveredBottom).toHaveBeenLastCalledWith(0);
  });

  it("M02: closing Keys keeps held modifiers, and shows them on its button", () => {
    const { control, keys } = dockFixture();
    control("keys").fire("click");
    keys.toggleModifier("Control");
    keys.toggleModifier("Alt");
    control("keys").fire("click");
    expect(keys.modifierHeld("Control")).toBe(true);
    expect(keys.modifierHeld("Alt")).toBe(true);
    expect(control("keys").getAttribute("data-modifiers-held")).toBe("Ctrl+Alt");
    expect(control("keys").getAttribute("aria-label")).toBe("Keys, Ctrl+Alt held");
  });

  it("M02: names a held Super Win, as a PC keyboard prints it", () => {
    const { control, keys } = dockFixture();
    keys.toggleModifier("Control");
    keys.toggleModifier("Super");
    expect(control("keys").getAttribute("data-modifiers-held")).toBe("Ctrl+Win");
    expect(control("keys").getAttribute("aria-label")).toBe("Keys, Ctrl+Win held");
  });

  it("M02: keeps a held modifier visible on the collapsed dock handle", () => {
    const { control, keys, show } = dockFixture();
    keys.toggleModifier("Control");
    keys.toggleModifier("Shift");
    control("hide").fire("click");
    expect(show.getAttribute("data-modifiers-held")).toBe("Ctrl+Shift");
    expect(show.getAttribute("aria-label")).toBe("Show controls, Ctrl+Shift held");
    keys.toggleModifier("Control");
    keys.toggleModifier("Shift");
    expect(show.getAttribute("data-modifiers-held")).toBeNull();
    expect(show.getAttribute("aria-label")).toBe("Show controls");
    expect(control("keys").getAttribute("aria-label")).toBe("Keys");
  });

  it("U01: stops a held key when the phone rotates", () => {
    let onResize: () => void = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          onResize = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const { control, root, stopRepeat } = dockFixture();
    root.clientWidth = 390;
    onResize();
    control("keys").fire("click");
    stopRepeat.mockClear();
    onResize();
    expect(stopRepeat).not.toHaveBeenCalled();
    root.clientWidth = 844;
    onResize();
    expect(stopRepeat).toHaveBeenCalledOnce();
  });

  it("test 12: guards the stage after a control that moves the dock", () => {
    const { control, show, trackpad } = dockFixture();
    for (const name of ["keys", "help", "scroll"]) {
      trackpad.suppressTaps.mockClear();
      control(name).fire("click");
      expect(trackpad.suppressTaps).toHaveBeenCalledOnce();
    }
    trackpad.suppressTaps.mockClear();
    control("zoom-in").fire("click");
    expect(trackpad.suppressTaps).not.toHaveBeenCalled();
    control("hide").fire("click");
    expect(trackpad.suppressTaps).toHaveBeenCalledOnce();
    show.fire("click");
    expect(trackpad.suppressTaps).toHaveBeenCalledTimes(2);
  });

  it("test 12: a long press on the dock opens no browser menu", () => {
    const { control } = dockFixture();
    expect(control("keys").fire("contextmenu")).toBe(true);
  });

  it("marks a held modifier as pressed on the Keys panel", () => {
    const { ctrl, keys } = dockFixture();
    expect(ctrl.getAttribute("aria-pressed")).toBe("false");
    keys.toggleModifier("Control");
    expect(ctrl.getAttribute("aria-pressed")).toBe("true");
    keys.toggleModifier("Control");
    expect(ctrl.getAttribute("aria-pressed")).toBe("false");
  });

  it("zooms around the pointer on touch", () => {
    const { control, view } = dockFixture();
    control("zoom-in").fire("click");
    expect(view.zoomAt).toHaveBeenCalledWith(1.5, 120, 300);
    control("zoom-out").fire("click");
    expect(view.zoomAt).toHaveBeenLastCalledWith(1 / 1.5, 120, 300);
  });

  it("zooms for the app's More as its own buttons do, and says when it cannot", () => {
    const { dock, onZoomableChange, setTrackpad, view } = dockFixture();
    expect(onZoomableChange).toHaveBeenLastCalledWith(true);
    dock.zoom("in");
    expect(view.zoomAt).toHaveBeenLastCalledWith(1.5, 120, 300);
    dock.zoom("out");
    expect(view.zoomAt).toHaveBeenLastCalledWith(1 / 1.5, 120, 300);
    setTrackpad(false);
    expect(onZoomableChange).toHaveBeenLastCalledWith(false);
    view.zoomAt.mockClear();
    dock.zoom("in");
    expect(view.zoomAt).not.toHaveBeenCalled();
    expect(view.zoomAtCenter).not.toHaveBeenCalled();
    setTrackpad(true);
    expect(onZoomableChange).toHaveBeenLastCalledWith(true);
  });

  it("zooms around the stage center for a mouse, and fits", () => {
    const { control, view } = dockFixture({ touch: false });
    control("zoom-in").fire("click");
    expect(view.zoomAtCenter).toHaveBeenCalledWith(1.5);
    expect(view.zoomAt).not.toHaveBeenCalled();
    control("fit").fire("click");
    expect(view.fit).toHaveBeenCalledOnce();
  });

  it("does what a button does for the app's More, while the bar has no room for it", () => {
    const { dock, helpPanel, scrollPanel, trackpad, view } = dockFixture();
    dock.press("scroll");
    expect(scrollPanel.hidden).toBe(false);
    expect(trackpad.suppressTaps).toHaveBeenCalledOnce();
    dock.press("help");
    expect(scrollPanel.hidden).toBe(true);
    expect(helpPanel.hidden).toBe(false);
    // As its button, it closes what it opened.
    dock.press("help");
    expect(helpPanel.hidden).toBe(true);
    dock.press("fit");
    expect(view.fit).toHaveBeenCalledOnce();
    dock.press("touch");
    expect(trackpad.setEnabled).toHaveBeenLastCalledWith(false);
    // Fit is disabled in direct touch, as its button is.
    dock.press("fit");
    expect(view.fit).toHaveBeenCalledOnce();
    dock.press("touch");
    expect(trackpad.setEnabled).toHaveBeenLastCalledWith(true);
    // Only the buttons More can hold.
    for (const name of ["keyboard", "hide", "show", "close"]) {
      dock.press(name as "fit");
    }
    expect(view.zoomAt).not.toHaveBeenCalled();
    expect(view.fit).toHaveBeenCalledOnce();
  });

  it("opens Keys and zooms for the app's More, which the column with a mouse moves there", () => {
    const { dock, onPressedChange, panelKeys, view } = dockFixture({ touch: false, keys: true });
    dock.press("keys");
    expect(panelKeys.hidden).toBe(false);
    expect(onPressedChange).toHaveBeenLastCalledWith(["keys"]);
    dock.press("keys");
    expect(panelKeys.hidden).toBe(true);
    expect(onPressedChange).toHaveBeenLastCalledWith([]);
    dock.press("zoom-in");
    expect(view.zoomAtCenter).toHaveBeenLastCalledWith(1.5);
    dock.press("zoom-out");
    expect(view.zoomAtCenter).toHaveBeenLastCalledWith(1 / 1.5);
  });

  it("tells the app which of Keys, Scroll settings, Help and Touch mode are on", () => {
    const { control, onPressedChange, setTrackpad } = dockFixture();
    expect(onPressedChange).toHaveBeenLastCalledWith(["touch"]);
    control("help").fire("click");
    expect(onPressedChange).toHaveBeenLastCalledWith(["help", "touch"]);
    control("scroll").fire("click");
    expect(onPressedChange).toHaveBeenLastCalledWith(["scroll", "touch"]);
    setTrackpad(false);
    expect(onPressedChange).toHaveBeenLastCalledWith(["scroll"]);
    control("keys").fire("click");
    expect(onPressedChange).toHaveBeenLastCalledWith(["keys"]);
  });

  it("opens one panel at a time and reports it on its button", () => {
    const { control, helpPanel, panelKeys, scrollPanel } = dockFixture();
    const open = () =>
      [panelKeys, helpPanel, scrollPanel].map(
        (panel) => !panel.hidden && panel.getAttribute("data-dock"),
      );
    const expanded = () =>
      ["keys", "help", "scroll"].map((name) => control(name).getAttribute("aria-expanded"));
    expect(expanded()).toEqual(["false", "false", "false"]);
    control("keys").fire("click");
    expect(open()).toEqual(["keys-panel", false, false]);
    expect(expanded()).toEqual(["true", "false", "false"]);
    control("help").fire("click");
    expect(open()).toEqual([false, "help-panel", false]);
    expect(expanded()).toEqual(["false", "true", "false"]);
    control("scroll").fire("click");
    expect(open()).toEqual([false, false, "scroll-panel"]);
    expect(expanded()).toEqual(["false", "false", "true"]);
    control("keys").fire("click");
    expect(open()).toEqual(["keys-panel", false, false]);
    control("scroll").fire("click");
    control("scroll").fire("click");
    expect(open()).toEqual([false, false, false]);
    expect(expanded()).toEqual(["false", "false", "false"]);
  });

  it("closes Scroll settings from its own Close as its button does, guarding the stage", () => {
    const { closeScroll, control, scrollPanel, trackpad, view } = dockFixture();
    control("scroll").fire("click");
    expect(scrollPanel.hidden).toBe(false);
    trackpad.suppressTaps.mockClear();
    view.setCoveredBottom.mockClear();
    closeScroll.fire("click");
    expect(scrollPanel.hidden).toBe(true);
    expect(control("scroll").getAttribute("aria-expanded")).toBe("false");
    expect(trackpad.suppressTaps).toHaveBeenCalledOnce();
    expect(view.setCoveredBottom).toHaveBeenCalledWith(0);
    // It opens again from its button, as after closing it there.
    control("scroll").fire("click");
    expect(scrollPanel.hidden).toBe(false);
    expect(control("scroll").getAttribute("aria-expanded")).toBe("true");
  });

  it("stops a held key when Scroll settings opens over Keys", () => {
    const { control, stopRepeat } = dockFixture();
    control("keys").fire("click");
    stopRepeat.mockClear();
    control("scroll").fire("click");
    expect(stopRepeat).toHaveBeenCalledOnce();
  });

  it("shows Scroll settings only on touch, since only fingers scroll", () => {
    expect(dockFixture().visible()).toContain("scroll");
    expect(dockFixture({ nativeKeys: true }).visible()).toContain("scroll");
    expect(dockFixture({ touch: false }).visible()).not.toContain("scroll");
  });

  it("closes an open panel when it collapses", () => {
    const { control, panelKeys, scrollPanel, show } = dockFixture();
    control("scroll").fire("click");
    control("hide").fire("click");
    expect(scrollPanel.hidden).toBe(true);
    expect(control("scroll").getAttribute("aria-expanded")).toBe("false");
    show.fire("click");
    control("keys").fire("click");
    control("hide").fire("click");
    expect(panelKeys.hidden).toBe(true);
    show.fire("click");
    expect(panelKeys.hidden).toBe(true);
  });

  it("stops a held key when the Keys panel closes", () => {
    const { control, stopRepeat } = dockFixture();
    control("keys").fire("click");
    stopRepeat.mockClear();
    control("keys").fire("click");
    expect(stopRepeat).toHaveBeenCalledOnce();
  });

  it("never takes focus from the keyboard field", () => {
    const { control, show } = dockFixture();
    expect(control("zoom-in").fire("mousedown")).toBe(true);
    expect(show.fire("mousedown")).toBe(true);
  });

  it("removes itself on detach", () => {
    const { control, detach, dock, root, trackpadListeners, view } = dockFixture();
    control("keys").fire("click");
    detach();
    expect(root.hidden).toBe(true);
    expect(root.listenerCount).toBe(0);
    expect(trackpadListeners.size).toBe(0);
    control("zoom-in").fire("click");
    dock.zoom("in");
    dock.press("fit");
    expect(view.zoomAt).not.toHaveBeenCalled();
    expect(view.fit).not.toHaveBeenCalled();
  });
});

describe("remote dock packaging", () => {
  const root = path.resolve(import.meta.dirname, "../../computer");
  const read = (name: string) => readFileSync(path.join(root, name), "utf8");

  it("ships in the computer image", () => {
    expect(read("Dockerfile")).toMatch(
      /COPY --chmod=644 remote-dock\.js \/usr\/share\/novnc\/remote-dock\.js/,
    );
    expect(read("start.sh")).toMatch(/\$NOVNC_ROOT\/remote-dock\.js/);
    expect(COMPUTER_IMAGE_CONTEXT_FILES).toContain("remote-dock.js");
  });

  it("replaces the old controls in the embed, for touch and for a mouse", () => {
    const embed = read("embed.html");
    expect(embed).toMatch(/from "\.\/remote-dock\.js"/);
    expect(embed.match(/attachRemoteDock\(\{/g)).toHaveLength(2);
    expect(embed.match(/attachHostBar\(root, \{/g)).toHaveLength(2);
    expect(embed).not.toMatch(/mobile-view-controls/);
    // The phone keyboard's own paste is enough, so the dock has no Paste.
    expect(embed).not.toMatch(/data-dock="paste"|__rakazoNativePaste/);
  });

  it("keeps dock touches off the page", () => {
    expect(read("embed.html")).toMatch(
      /#remote-dock,\s*#remote-dock \*\s*\{\s*touch-action: none;\s*overscroll-behavior: none;/,
    );
  });

  describe("stacking", () => {
    const embed = read("embed.html");
    const css = embed
      .slice(embed.indexOf("<style>"), embed.indexOf("</style>"))
      .replace(/\/\*[\s\S]*?\*\//g, "");
    /** The bodies of every rule whose selector list names exactly `selector`. */
    const rules = (selector: string) =>
      [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
        .filter(([, selectors]) =>
          (selectors ?? "").split(",").some((item) => item.trim() === selector),
        )
        .map(([, , body]) => body ?? "");
    const zIndex = (selector: string) => {
      const values = rules(selector).flatMap((body) => [...body.matchAll(/z-index: (\d+);/g)]);
      return values.length ? Number(values.at(-1)?.[1]) : null;
    };
    const panels = ["#mobile-key-bar", "#dock-help", "#dock-scroll", "#paste-notice"];

    it("puts the pointer and every panel in the dock, one stacking context", () => {
      const start = embed.indexOf('<div id="remote-dock"');
      const end = embed.indexOf('id="mobile-keyboard-input"');
      const ids = ["mobile-pointer", ...panels.map((name) => name.slice(1))];
      for (const id of ids) {
        const at = embed.indexOf(`id="${id}"`);
        expect(at, id).toBeGreaterThan(start);
        expect(at, id).toBeLessThan(end);
      }
      // Nothing between the dock and its panels makes a context of its own.
      for (const body of rules("#dock-layout")) {
        expect(body).not.toMatch(/z-index|position|transform|filter|opacity|isolation|contain/);
      }
    });

    it("draws the pointer above the bar and every panel above the pointer", () => {
      const pointer = zIndex("#mobile-pointer");
      expect(pointer).toBe(1);
      expect(zIndex("#mobile-controls")).toBeNull();
      for (const panel of panels) expect(zIndex(panel), panel).toBeGreaterThan(pointer ?? 0);
    });

    it("places the pointer from the page's origin, like the client points it is given", () => {
      expect(rules("#mobile-pointer").join("")).toMatch(
        /position: absolute;\s*left: 0;\s*top: calc\(-1 \* var\(--mobile-visual-top, 0px\)\);/,
      );
      // The dock it is placed in starts at that same line.
      expect(rules("#remote-dock").join("")).toMatch(
        /position: fixed;\s*left: 0;\s*top: var\(--mobile-visual-top, 0px\);/,
      );
    });
  });

  it("puts Scroll settings right after Keys and before Touch mode, on touch only", () => {
    const embed = read("embed.html");
    const controls = embed.slice(embed.indexOf('<div id="mobile-controls"'));
    const at = (name: string) => controls.indexOf(`data-dock="${name}"`);
    expect(at("keyboard")).toBeGreaterThan(0);
    expect(at("keys")).toBeLessThan(at("scroll"));
    expect(at("scroll")).toBeLessThan(at("zoom-out"));
    expect(at("scroll")).toBeLessThan(at("touch"));
    expect(embed).toMatch(
      /<button type="button" data-dock="scroll" aria-label="Scroll settings" title="Scroll settings" aria-expanded="false" hidden>/,
    );
    const order = (name: string) =>
      Number(
        embed.match(
          new RegExp(
            `html\\[data-host-bar\\] #remote-dock \\[data-dock="${name}"\\] \\{ order: (\\d+); \\}`,
          ),
        )?.[1],
      );
    expect(["keyboard", "keys", "scroll", "touch", "fit", "help"].map(order)).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
  });

  it("draws Touch mode's icon as one filled shape", () => {
    const embed = read("embed.html");
    const button = embed.match(/<button id="mobile-trackpad"[^>]*>([\s\S]*?)<\/button>/)?.[1];
    expect(button).toMatch(
      /<svg aria-hidden="true" viewBox="0 0 24 24"><path fill="currentColor" stroke="none" fill-rule="evenodd" d="M11\.99 21\.72/,
    );
    expect(button).not.toMatch(/stroke-width/);
  });

  it("tells the gestures in Help, leaving out the two-finger scroll when three fingers scroll", () => {
    const embed = read("embed.html");
    const help = embed.match(/<ul id="dock-help"[^>]*>([\s\S]*?)<\/ul>/)?.[1] ?? "";
    const lines = [...help.matchAll(/<span>([^<]*)<\/span>/g)].map(([, text]) => text);
    expect(lines).toEqual([
      "Move",
      "Tap: click",
      "Double tap: double-click",
      "Hold: right-click",
      "Two-finger tap: right-click",
      "Three-finger tap: middle click",
      "Double tap, hold, move: drag",
      "Two fingers apart or together: zoom",
      "Two fingers far, apart or together: zoom",
      "Two fingers, same way: move the screen",
      "Two fingers close, same way: scroll",
      "Two fingers close: scroll",
      "Three fingers: scroll",
    ]);
    expect(help).toMatch(/<li data-help="close-scroll">[\s\S]*?close, same way: scroll/);
    expect(embed).toMatch(
      /html\[data-scroll-with="three"\] #dock-help \[data-help="close-scroll"\] \{\s*display: none;/,
    );
  });

  it("swaps Help's zoom and close-scroll lines when close fingers do not pinch", () => {
    const embed = read("embed.html");
    const help = embed.match(/<ul id="dock-help"[^>]*>([\s\S]*?)<\/ul>/)?.[1] ?? "";
    expect(help).toMatch(/<li data-help="zoom">[\s\S]*?<span>Two fingers apart or together: zoom/);
    expect(help).toMatch(/<li data-help="far-zoom">[\s\S]*?<span>Two fingers far, apart or/);
    expect(help).toMatch(
      /<li data-help="close-scroll-only">[\s\S]*?<span>Two fingers close: scroll/,
    );
    const off = String.raw`html\[data-close-pinch="off"\]:not\(\[data-scroll-with="three"\]\)\s+#dock-help\s+`;
    // Hidden unless the box is unticked, and then they replace the lines that are no longer true.
    expect(embed).toMatch(
      new RegExp(
        String.raw`#dock-help :is\(\[data-help="far-zoom"\], \[data-help="close-scroll-only"\]\),\s*` +
          off +
          String.raw`:is\(\[data-help="zoom"\], \[data-help="close-scroll"\]\) \{\s*display: none;`,
      ),
    );
    expect(embed).toMatch(
      new RegExp(
        `${off}${String.raw`:is\(\[data-help="far-zoom"\], \[data-help="close-scroll-only"\]\) \{\s*display: flex;`}`,
      ),
    );
  });

  it("hides from the bar the buttons the app's More holds, and only those", () => {
    const embed = read("embed.html");
    expect(embed).toMatch(
      /html\[data-host-bar-moved~="scroll"\] #remote-dock \[data-dock="scroll"\],\s*html\[data-host-bar-moved~="help"\] #remote-dock \[data-dock="help"\],\s*html\[data-host-bar-moved~="fit"\] #remote-dock \[data-dock="fit"\],\s*html\[data-host-bar-moved~="touch"\] #remote-dock \[data-dock="touch"\],\s*html\[data-host-bar-moved~="keys"\] #remote-dock \[data-dock="keys"\],\s*html\[data-host-bar-moved~="zoom-in"\] #remote-dock \[data-dock="zoom-in"\],\s*html\[data-host-bar-moved~="zoom-out"\] #remote-dock \[data-dock="zoom-out"\] \{\s*display: none;\s*\}/,
    );
    // The phone keyboard always stays: More cannot open it.
    expect(embed).not.toMatch(/data-host-bar-moved~="keyboard"/);
    expect(embed).toMatch(/onAction: \(name\) => remoteDock\?\.press\(name\)/);
    expect(embed).toMatch(/onPressedChange: hostBar\.setPressed/);
  });

  it("draws the column with a mouse dark, zoom first, and none of it while hidden", () => {
    const embed = read("embed.html");
    expect(embed).toMatch(/html\[data-host-bar-desktop\] \{\s*color-scheme: dark;\s*\}/);
    expect(embed).toMatch(
      /html\[data-host-bar-desktop\] #remote-dock::before \{\s*background: #0a0a0a;/,
    );
    expect(embed).toMatch(
      /html\[data-host-bar-desktop\] #remote-dock #mobile-controls button \{\s*border-color: #f5f5f538;\s*background: #0a0a0a;\s*color: #f5f5f5;/,
    );
    // The page's buttons end above the app's Hide controls.
    expect(embed).toMatch(
      /html\[data-host-bar-desktop\] #remote-dock #mobile-controls\[data-dock\] \{\s*height: calc\(var\(--mobile-visual-height, 100%\) - var\(--host-bar-bottom, 0px\)\);/,
    );
    const order = (name: string) =>
      Number(
        embed.match(
          new RegExp(
            `html\\[data-host-bar-desktop\\] #remote-dock \\[data-dock="${name}"\\] \\{ order: (\\d+); \\}`,
          ),
        )?.[1],
      );
    const column = ["zoom-in", "fit", "zoom-out", "keys", "keyboard", "scroll", "touch", "help"];
    expect(column.map(order)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(embed).toMatch(
      /html\[data-host-bar-hidden\] #remote-dock::before,\s*html\[data-host-bar-hidden\] #remote-dock #mobile-controls\[data-dock\] \{\s*display: none;\s*\}/,
    );
  });

  it("gives a mouse the app's column, with Keys and its own key panel", () => {
    const embed = read("embed.html");
    const mouseStart = embed.indexOf("} else {\n          attachPageLock();");
    expect(mouseStart).toBeGreaterThan(0);
    const mouse = embed.slice(mouseStart);
    expect(mouse).toMatch(/keys = createRemoteKeys\(rfb, \{ lookupKeysym: keysyms\.lookup \}\);/);
    expect(mouse).toMatch(
      /attachRemoteKeyBar\(document\.getElementById\("mobile-key-bar"\), \{ keys \}\);/,
    );
    expect(mouse).toMatch(
      /window\.addEventListener\("blur", \(\) => keys\.releaseAll\(\{ keepHeld: true \}\)\);/,
    );
    expect(mouse).toMatch(/rfb\.addEventListener\("disconnect", \(\) => keys\.releaseAll\(\)\);/);
    expect(mouse).toMatch(
      /const hostBar = attachHostBar\(root, \{\s*buttons: \["keys", "fit"\],\s*onZoom: \(direction\) => remoteDock\?\.zoom\(direction\),\s*onAction: \(name\) => remoteDock\?\.press\(name\),\s*\}\);/,
    );
    expect(mouse).toMatch(
      /remoteDock = attachRemoteDock\(\{\s*root: dock,\s*view,\s*keys,\s*onZoomableChange: hostBar\.setZoomable,\s*onPressedChange: hostBar\.setPressed,\s*\}\);/,
    );
    // Watching with a mouse says so too, so the column is ready when control starts.
    expect(embed).toMatch(/\} else if \(rfb\.viewOnly\) \{[^}]*attachHostBar\(root\);\s*\}/);
  });

  it("R21: limits the Keys panel to the visible height and scrolls inside it", () => {
    const embed = read("embed.html");
    expect(embed).toMatch(
      /#mobile-key-bar \{[^}]*max-height: calc\(100% - var\(--keys-clear-top\) \+ 8px\);[^}]*overflow-y: auto;[^}]*overscroll-behavior: contain;/,
    );
    expect(embed).toMatch(
      /#remote-dock #mobile-key-bar,\s*#remote-dock #mobile-key-bar \*\s*\{\s*touch-action: pan-y;/,
    );
    expect(embed).toMatch(/data-dock="keys-panel"[^>]*data-scrolls-itself/);
    expect(embed).not.toMatch(/keys-page/);
  });

  it("leaves zoom in and out to the app's More under its top bar, and keeps them otherwise", () => {
    const embed = read("embed.html");
    // The column with a mouse keeps them, since its More has no zoom rows.
    expect(embed).toMatch(
      /html\[data-host-bar\]:not\(\[data-host-bar-desktop\]\) #remote-dock :is\(\[data-dock="zoom-out"\], \[data-dock="zoom-in"\]\) \{\s*display: none;/,
    );
    expect(embed).toMatch(/data-dock="zoom-in"/);
    expect(embed).toMatch(/onZoomableChange: hostBar\.setZoomable/);
  });

  it("puts the screen beside the app's rail in landscape, and its buttons in the rail", () => {
    const embed = read("embed.html");
    // The rail is as wide as all its columns, and the screen gives up that width.
    expect(embed).toMatch(
      /html\[data-host-bar\] \{[^}]*--host-rail-width: calc\(var\(--host-bar-width\) \* var\(--host-bar-columns, 1\)\);/,
    );
    expect(embed).toMatch(
      /html\[data-host-bar\] #stage \{[^}]*width: calc\(100% - var\(--host-rail-width\)\);/,
    );
    expect(embed).toMatch(
      /html\[data-host-bar="right"\] #remote-dock::before \{[^}]*width: var\(--host-rail-width\);[^}]*border-left: 1px solid/,
    );
    // One upright column, and a next one to its left only when attachHostBar gives the rail one.
    expect(embed).toMatch(
      /html\[data-host-bar="right"\] #remote-dock #mobile-controls\[data-dock\] \{[^}]*right: 0;\s*width: var\(--host-rail-width\);\s*top: var\(--mobile-visual-top, 0px\);\s*height: var\(--mobile-visual-height, 100%\);\s*flex-direction: column;\s*flex-wrap: wrap-reverse;[^}]*gap: 8px 0;[^}]*padding: 6px 0 0;/,
    );
    expect(embed).toMatch(
      /html\[data-host-bar="right"\] #remote-dock #mobile-controls button \{[^}]*margin: 0 calc\(\(var\(--host-bar-width\) - 36px\) \/ 2\);/,
    );
    // Only the first column starts under the app's controls, 2 px below them.
    expect(embed).toMatch(
      /html\[data-host-bar="right"\] #remote-dock #mobile-controls\[data-dock\]::before \{\s*content: "";\s*flex: none;\s*width: var\(--host-bar-width\);\s*height: max\(0px, var\(--host-bar-top\) - 12px\);\s*\}/,
    );
    // The Keys panel and the notices stay left of the whole rail.
    expect(embed).toMatch(
      /html\[data-host-bar="right"\] #remote-dock #dock-layout \{\s*padding-right: calc\(var\(--host-rail-width\) \+ 8px\);/,
    );
    expect(embed).toMatch(
      /html\[data-host-bar\] :is\(#screen-reconnecting, #remote-dock #paste-notice\) \{\s*left: calc\(\(100% - var\(--host-rail-width\)\) \/ 2\);/,
    );
    // Reconnecting sits at the top, just under the bar (none in landscape), not over the middle.
    expect(embed).toMatch(
      /#screen-reconnecting \{\s*position: fixed;\s*left: 50%;\s*top: calc\(var\(--mobile-visual-top, 0px\) \+ var\(--host-bar-height, 0px\) \+ 12px\);\s*transform: translateX\(-50%\);/,
    );
    // The held-modifier badge reaches over the screen instead of being cut at the rail's edge.
    expect(embed).toMatch(
      /html\[data-host-bar="right"\] #remote-dock #mobile-controls\[data-dock\] \{[^}]*overflow: visible;/,
    );
  });

  it("never lays the rail's buttons out over the screen, nor hides them from both bar and More", () => {
    const embed = read("embed.html");
    for (const file of [embed, read("remote-connection.js"), read("remote-dock.js")]) {
      expect(file).not.toMatch(/beside"|data-host-bar-fit|"fewest"|"few"/);
    }
    // Everything beside the rail goes by its whole width.
    expect(embed).not.toMatch(/right: var\(--host-bar-width\);/);
  });

  it("opens Help under the bar, beside the rail", () => {
    expect(read("embed.html")).toMatch(
      /html\[data-host-bar\] #remote-dock #dock-help \{\s*position: fixed;\s*top: calc\(var\(--mobile-visual-top, 0px\) \+ var\(--host-bar-height\) \+ 8px\);\s*left: 8px;\s*right: calc\(var\(--host-rail-width\) \+ 8px\);/,
    );
  });

  it("lets a press on a disabled control reach the dock, so focus stays put", () => {
    expect(read("embed.html")).toMatch(/#remote-dock button:disabled \{[^}]*pointer-events: none;/);
  });
});
