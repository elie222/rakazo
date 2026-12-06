import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  attachGestureSettingsMemory,
  attachGestureSettingsPanel,
  clampGap,
  createGestureSettings,
  DEFAULT_GESTURE_SETTINGS,
  GESTURE_SETTINGS,
  normalizeGestureSettings,
} from "../../computer/remote-gesture-settings.js";
import type { GestureEvent } from "../../computer/remote-gestures.js";
import { createGestureRecognizer } from "../../computer/remote-gestures.js";
import { COMPUTER_IMAGE_CONTEXT_FILES } from "./computer-image-files.js";

/** Like localStorage, holding only strings. */
function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, String(value));
    },
  };
}

const saved = (value: unknown) =>
  memoryStorage({ [GESTURE_SETTINGS.STORAGE_KEY]: JSON.stringify(value) });

describe("gesture settings", () => {
  it("keeps a valid close-finger pinch, and takes the fallback's for anything else", () => {
    const off = { mode: "gap", gapPx: 120, closePinch: false } as const;
    expect(normalizeGestureSettings({ closePinch: false })).toEqual(off);
    expect(normalizeGestureSettings({ closePinch: "no" }, off)).toEqual(off);
    expect(normalizeGestureSettings({ closePinch: 0 })).toEqual(DEFAULT_GESTURE_SETTINGS);
    // A fallback saved before the setting existed gets the default.
    expect(normalizeGestureSettings({}, { mode: "three", gapPx: 100 })).toEqual({
      mode: "three",
      gapPx: 100,
      closePinch: true,
    });
  });

  it("defaults to scrolling with two fingers closer than 120 px", () => {
    expect(DEFAULT_GESTURE_SETTINGS).toEqual({ mode: "gap", gapPx: 120, closePinch: true });
    expect(createGestureSettings({ storage: () => memoryStorage() }).get()).toEqual(
      DEFAULT_GESTURE_SETTINGS,
    );
  });

  it.each([
    ["no storage", () => null],
    [
      "storage that cannot be reached",
      () => {
        throw new Error("SecurityError");
      },
    ],
    [
      "storage that cannot be read",
      () => ({
        getItem: () => {
          throw new Error("blocked");
        },
        setItem() {},
      }),
    ],
    ["a broken value", () => memoryStorage({ [GESTURE_SETTINGS.STORAGE_KEY]: "{not json" })],
    ["a value of the wrong shape", () => saved(["three", 120])],
    ["fields of the wrong type", () => saved({ mode: "four", gapPx: "120" })],
  ])("uses the defaults with %s", (_name, storage) => {
    expect(createGestureSettings({ storage }).get()).toEqual(DEFAULT_GESTURE_SETTINGS);
  });

  it("keeps each saved field that is valid", () => {
    expect(createGestureSettings({ storage: () => saved({ mode: "three" }) }).get()).toEqual({
      mode: "three",
      gapPx: 120,
      closePinch: true,
    });
    expect(createGestureSettings({ storage: () => saved({ mode: 7, gapPx: 100 }) }).get()).toEqual({
      mode: "gap",
      gapPx: 100,
      closePinch: true,
    });
  });

  it("lets an 80 px gap saved before the default became 120 px give way to it", () => {
    const { STORAGE_KEY, LEGACY_STORAGE_KEY, LEGACY_DEFAULT_GAP_PX } = GESTURE_SETTINGS;
    expect(STORAGE_KEY).not.toBe(LEGACY_STORAGE_KEY);
    expect(LEGACY_DEFAULT_GAP_PX).toBe(80);
    const loaded = (value: unknown) =>
      createGestureSettings({
        storage: () => memoryStorage({ [LEGACY_STORAGE_KEY]: JSON.stringify(value) }),
      }).get();
    // Every change saved the whole set, so a change of mode alone kept the old default.
    expect(loaded({ mode: "three", gapPx: 80 })).toEqual({
      mode: "three",
      gapPx: 120,
      closePinch: true,
    });
    // Any other gap was the person's own.
    expect(loaded({ mode: "gap", gapPx: 100 })).toEqual({
      mode: "gap",
      gapPx: 100,
      closePinch: true,
    });
    expect(loaded("{not json")).toEqual(DEFAULT_GESTURE_SETTINGS);
    // From now on an 80 px gap is one the person chose, and what is saved now wins.
    const storage = memoryStorage({
      [LEGACY_STORAGE_KEY]: JSON.stringify({ mode: "gap", gapPx: 100 }),
    });
    createGestureSettings({ storage: () => storage }).set({ gapPx: 80 });
    expect(JSON.parse(storage.items.get(STORAGE_KEY) ?? "null")).toEqual({
      mode: "gap",
      gapPx: 80,
      closePinch: true,
    });
    expect(createGestureSettings({ storage: () => storage }).get()).toEqual({
      mode: "gap",
      gapPx: 80,
      closePinch: true,
    });
  });

  it("clamps a gap to the slider's range and steps", () => {
    expect(GESTURE_SETTINGS).toMatchObject({ GAP_MIN_PX: 40, GAP_MAX_PX: 200, GAP_STEP_PX: 4 });
    expect(clampGap(10)).toBe(40);
    expect(clampGap(500)).toBe(200);
    expect(clampGap(87)).toBe(88);
    expect(clampGap(85.9)).toBe(84);
    expect(clampGap(Number.NaN)).toBeNull();
    expect(clampGap(Number.POSITIVE_INFINITY)).toBeNull();
    expect(clampGap("90")).toBeNull();
    expect(normalizeGestureSettings({ mode: "gap", gapPx: 999 })).toEqual({
      mode: "gap",
      gapPx: 200,
      closePinch: true,
    });
  });

  it("saves a change, tells listeners, and is there again after a reload", () => {
    const storage = memoryStorage();
    const settings = createGestureSettings({ storage: () => storage });
    const heard: unknown[] = [];
    const stop = settings.subscribe((next) => heard.push(next));
    expect(settings.set({ gapPx: 101 })).toEqual({ mode: "gap", gapPx: 100, closePinch: true });
    settings.set({ mode: "three" });
    expect(heard).toEqual([
      { mode: "gap", gapPx: 100, closePinch: true },
      { mode: "three", gapPx: 100, closePinch: true },
    ]);
    stop();
    settings.set({ mode: "gap" });
    expect(heard).toHaveLength(2);
    expect(createGestureSettings({ storage: () => storage }).get()).toEqual({
      mode: "gap",
      gapPx: 100,
      closePinch: true,
    });
  });

  it("keeps the current value for an invalid change, and tells no one of no change", () => {
    const settings = createGestureSettings({ storage: () => saved({ mode: "gap", gapPx: 120 }) });
    const heard: unknown[] = [];
    settings.subscribe((next) => heard.push(next));
    settings.set({ gapPx: Number.NaN });
    settings.set({ mode: "four" as never });
    settings.set({ gapPx: 120 });
    expect(settings.get()).toEqual({ mode: "gap", gapPx: 120, closePinch: true });
    expect(heard).toEqual([]);
  });

  it("still applies a change that storage refuses to save", () => {
    const settings = createGestureSettings({
      storage: () => ({
        getItem: () => null,
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
      }),
    });
    expect(settings.set({ gapPx: 100 })).toEqual({ mode: "gap", gapPx: 100, closePinch: true });
    expect(settings.get()).toEqual({ mode: "gap", gapPx: 100, closePinch: true });
  });

  it("reaches the recognizer at the next landing, without a new recognizer", () => {
    const settings = createGestureSettings({ storage: () => memoryStorage() });
    const events: GestureEvent[] = [];
    const gestures = createGestureRecognizer({
      zoomRatio: () => 1,
      emit: (event) => events.push(event),
      settings: settings.get,
    });
    const swipeUp = () => {
      gestures.touchStart([
        { id: 1, x: 100, y: 300 },
        { id: 2, x: 150, y: 300 },
      ]);
      gestures.touchMove([
        { id: 1, x: 100, y: 240 },
        { id: 2, x: 150, y: 240 },
      ]);
      gestures.touchEnd([]);
    };
    swipeUp();
    expect(events.map((event) => event.type)).toEqual(["scroll", "scrollEnd"]);
    events.length = 0;
    settings.set({ mode: "three" });
    swipeUp();
    expect(events.map((event) => event.type)).toEqual(["view"]);
  });

  it("ships in the computer image, wired to the panel and the trackpad", () => {
    const root = path.resolve(import.meta.dirname, "../../computer");
    expect(readFileSync(path.join(root, "Dockerfile"), "utf8")).toMatch(
      /COPY --chmod=644 remote-gesture-settings\.js \/usr\/share\/novnc\/remote-gesture-settings\.js/,
    );
    expect(readFileSync(path.join(root, "start.sh"), "utf8")).toMatch(
      /"\$NOVNC_ROOT\/remote-gesture-settings\.js"/,
    );
    expect(COMPUTER_IMAGE_CONTEXT_FILES).toContain("remote-gesture-settings.js");
    const embed = readFileSync(path.join(root, "embed.html"), "utf8");
    expect(embed).toMatch(/gestureSettings: gestureSettings\.get/);
    expect(embed).toMatch(
      /const gestureSettings = createGestureSettings\(\);\s*attachGestureSettingsMemory\(gestureSettings\);/,
    );
    expect(embed).toMatch(
      /attachGestureSettingsPanel\(\{\s*panel: document\.getElementById\("dock-scroll"\),\s*settings: gestureSettings,\s*root,\s*\}\);/,
    );
    // The panel's controls carry what the module looks for, and the slider its range.
    expect(embed).toMatch(/<section id="dock-scroll" data-dock="scroll-panel"/);
    expect(embed).toMatch(/value="gap" data-scroll="mode" checked \/>Two fingers close together/);
    expect(embed).toMatch(/value="three" data-scroll="mode" \/>Three fingers/);
    // First under the first choice, ticked.
    expect(embed).toMatch(
      /<div data-scroll="gap-settings">\s*<label><input type="checkbox" data-scroll="close-pinch" checked \/>Pinch close fingers to zoom<\/label>/,
    );
    expect(embed).toMatch(
      /<input id="scroll-gap" type="range" min="40" max="200" step="4" value="120" data-scroll="gap" \/>/,
    );
    for (const name of ["gap-settings", "gap-value", "gap-strip", "gap-preview", "reset"]) {
      expect(embed).toContain(`data-scroll="${name}"`);
    }
  });
});

describe("the Scroll settings panel's layout", () => {
  const embed = readFileSync(
    path.resolve(import.meta.dirname, "../../computer/embed.html"),
    "utf8",
  );
  const panel = embed.slice(
    embed.indexOf('<section id="dock-scroll"'),
    embed.indexOf("</section>", embed.indexOf('<section id="dock-scroll"')),
  );
  const css = embed
    .slice(embed.indexOf("<style>"), embed.indexOf("</style>"))
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const ruleIn = (sheet: string, selector: string) =>
    [...sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
      ([, selectors]) => selectors?.replace(/\s+/g, " ").trim() === selector,
    )?.[2] ?? "";
  const rule = (selector: string) => ruleIn(css, selector);
  /** Every rule whose selector list names the panel itself, with its body. */
  const panelRules = () =>
    [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selectors]) =>
      (selectors ?? "").split(",").some((item) => /#dock-scroll$/.test(item.trim())),
    );
  const landscape = css.slice(
    css.indexOf("@container dock (orientation: landscape) {"),
    css.indexOf("@container dock (orientation: landscape) and"),
  );
  /** The markup of the element that opens with `opening`, up to its matching close. */
  const element = (opening: string) => {
    const start = panel.indexOf(opening);
    const tag = opening.match(/^<(\w+)/)?.[1] ?? "";
    let depth = 0;
    for (const match of panel.slice(start).matchAll(new RegExp(`<(/?)${tag}\\b`, "g"))) {
      depth += match[1] ? -1 : 1;
      if (depth === 0) return panel.slice(start, start + (match.index ?? 0));
    }
    return "";
  };

  it("puts Gap, its slider and its readout on one line", () => {
    const row = element('<div data-scroll="gap-row">');
    const at = (text: string) => row.indexOf(text);
    expect(at('<label for="scroll-gap">Gap</label>')).toBeGreaterThan(0);
    expect(at('<label for="scroll-gap">Gap</label>')).toBeLessThan(at('id="scroll-gap"'));
    expect(at('id="scroll-gap"')).toBeLessThan(at('data-scroll="gap-value"'));
    expect(rule('#dock-scroll [data-scroll="gap-row"]')).toMatch(
      /display: flex;\s*align-items: center;/,
    );
    expect(rule('#dock-scroll input[type="range"]')).toMatch(/flex: 1 1 auto;\s*min-width: 0;/);
  });

  it("draws the strip under it, with its dots, a hint and Reset at its right", () => {
    const settings = element('<div data-scroll="gap-settings">');
    expect(settings.indexOf('data-scroll="gap-row"')).toBeLessThan(
      settings.indexOf('data-scroll="measure-row"'),
    );
    const row = element('<div data-scroll="measure-row">');
    const strip = element('<div data-scroll="gap-strip"');
    expect(row).toContain(strip);
    const reset = row.indexOf('<button type="button" data-scroll="reset">Reset</button>');
    expect(row.indexOf(strip)).toBeLessThan(reset);
    expect(rule('#dock-scroll [data-scroll="measure-row"]')).toMatch(/display: flex;/);
    expect(rule('#dock-scroll [data-scroll="gap-strip"]')).toMatch(/flex: 1 1 auto;/);
    // Room for two fingertips at least, and more where the screen has it.
    expect(rule('#dock-scroll [data-scroll="gap-strip"]')).toMatch(
      /min-height: clamp\(60px, 25cqh, 160px\);/,
    );
    // Named and described for a screen reader, its dots only a picture.
    expect(strip).toMatch(
      /role="group" aria-label="Measure the gap" aria-describedby="scroll-gap-hint"/,
    );
    expect(strip).toContain(
      '<span id="scroll-gap-hint">Put two fingers here the way you scroll</span>',
    );
    expect(strip).toMatch(/data-scroll="gap-preview" aria-hidden="true">/);
    // All of it belongs to the first choice, which hides it for three fingers.
    expect(element('<div data-scroll="gap-settings">')).toContain(row);
  });

  it("heads the panel with Scroll with, and Close at its right", () => {
    const header = element('<div data-scroll="header">');
    const label = header.indexOf('<span id="scroll-with">Scroll with</span>');
    const close = header.indexOf(
      '<button type="button" data-dock="close" aria-label="Close" title="Close">',
    );
    expect(label).toBeGreaterThan(0);
    expect(label).toBeLessThan(close);
    // An X drawn like the dock's other icons.
    expect(header).toMatch(
      /<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6L6 18" \/><\/svg>/,
    );
    // The header comes first, and names the choice for a screen reader.
    expect(panel.indexOf('data-scroll="header"')).toBeLessThan(panel.indexOf("<fieldset"));
    expect(panel).toContain('<fieldset aria-labelledby="scroll-with">');
    expect(panel).not.toContain("<legend");
    expect(rule('#dock-scroll [data-scroll="header"]')).toMatch(
      /display: flex;\s*align-items: center;\s*justify-content: space-between;/,
    );
    // Close keeps the dock's button size: only Reset is made a text button.
    expect(rule('#dock-scroll [data-scroll="header"] button')).toMatch(/^\s*flex: none;\s*$/);
    expect(rule('#remote-dock #dock-scroll [data-scroll="reset"]')).toMatch(/width: auto;/);
    expect(rule("#remote-dock #dock-scroll button")).toBe("");
    expect(rule("#remote-dock button")).toMatch(/width: 44px;\s*height: 44px;/);
  });

  it("is opaque, with its rows in the middle at a width that reads well", () => {
    const base = rule("#dock-scroll");
    expect(base).toMatch(/background: Canvas;/);
    expect(base).toMatch(
      /display: grid;\s*grid-template-columns: minmax\(0, 480px\);\s*justify-content: center;\s*align-content: start;/,
    );
    // No rule shares the other panels' see-through background or rounded corners with it.
    for (const [, selectors, body] of panelRules()) {
      expect(body, selectors).not.toMatch(/Canvas \d+%|border-radius|box-shadow/);
    }
  });

  it("fills the page above the dock's bar without the app's bar, so the bar stays in reach", () => {
    const base = rule("#dock-scroll");
    // In the dock's column, before the bar: it takes the free height and the full width.
    expect(embed.indexOf('id="dock-scroll"')).toBeLessThan(embed.indexOf('id="mobile-controls"'));
    expect(base).toMatch(/flex: 1 1 0;\s*align-self: stretch;/);
    expect(base).toMatch(/min-height: 0;/);
    expect(base).toMatch(
      /margin: -8px calc\(-1 \* max\(8px, env\(safe-area-inset-right\)\)\) 0\s+calc\(-1 \* max\(8px, env\(safe-area-inset-left\)\)\);/,
    );
    expect(base).not.toMatch(/position|max-width/);
    // In landscape the bar is on the right, and the panel takes the full height left of it.
    expect(ruleIn(landscape, "#dock-scroll")).toMatch(
      /margin: -8px 0 calc\(-1 \* max\(8px, env\(safe-area-inset-bottom\)\)\)\s+calc\(-1 \* max\(8px, env\(safe-area-inset-left\)\)\);/,
    );
    expect(ruleIn(landscape, "#dock-scroll")).not.toMatch(/position|max-width|align-self/);
    expect(ruleIn(landscape, "#mobile-key-bar, #dock-help")).toMatch(/max-width: 640px;/);
  });

  it("covers the screen beside and below the dock's bar too, and keeps the bar above it", () => {
    // Nothing between the panel and the dock is positioned, so the backdrop fills the dock, which
    // is the visible screen, and lies under the panel's rows.
    expect(rule("html:not([data-host-bar]) #dock-scroll::before")).toMatch(
      /^\s*content: "";\s*position: absolute;\s*inset: 0;\s*z-index: -1;\s*background: Canvas;\s*$/,
    );
    expect(rule("#dock-layout")).not.toMatch(/position/);
    expect(rule("#dock-scroll")).not.toMatch(/position/);
    expect(rule("#remote-dock")).toMatch(/position: fixed;/);
    // The bar follows the panel, so only an open panel lifts it, above the panel's 2.
    expect(rule("#dock-scroll:not([hidden]) ~ #mobile-controls")).toMatch(/^\s*z-index: 3;\s*$/);
  });

  it("fills the screen under the app's top bar and left of its rail, at the visible height", () => {
    const underBar = rule("html[data-host-bar] #remote-dock #dock-scroll");
    expect(underBar).toMatch(
      /position: fixed;\s*top: calc\(var\(--mobile-visual-top, 0px\) \+ var\(--host-bar-height\)\);\s*left: 0;\s*right: var\(--host-rail-width\);\s*height: calc\(var\(--mobile-visual-height, 100vh\) - var\(--host-bar-height\)\);\s*margin: 0;/,
    );
    // Left of the whole rail, however many columns it has, from the top: the rail's
    // --host-bar-height is 0. Nothing of the rail lies over it.
    expect(underBar).not.toMatch(/border/);
    // Help and Keys keep their own places.
    expect(rule("html[data-host-bar] #remote-dock #dock-help")).toMatch(/left: 8px;/);
    expect(css).not.toMatch(/:is\(#dock-help, #dock-scroll\)/);
  });

  it("stays above the pointer in every layout", () => {
    const zIndexes = panelRules().flatMap(([, , body]) =>
      [...(body ?? "").matchAll(/z-index: (\d+);/g)].map(([, value]) => Number(value)),
    );
    expect(zIndexes).toEqual([2]);
    expect(rule("#mobile-pointer")).toMatch(/z-index: 1;/);
    expect(rule("#mobile-key-bar, #dock-help, #dock-scroll, #paste-notice")).toMatch(/z-index: 2;/);
  });

  it("scrolls itself when its rows do not fit, as with the phone keyboard up", () => {
    expect(embed).toMatch(/<section id="dock-scroll" data-dock="scroll-panel" data-scrolls-itself/);
    expect(rule("#dock-scroll")).toMatch(/overflow-y: auto;\s*overscroll-behavior: contain;/);
    // A finger scrolls it, except on the strip, which measures fingers instead.
    const panelRule = "#remote-dock #dock-scroll";
    expect(rule(`${panelRule}, ${panelRule} *`)).toMatch(/touch-action: pan-y;/);
    const stripRule = `${panelRule} [data-scroll="gap-strip"]`;
    expect(rule(`${stripRule}, ${stripRule} *`)).toMatch(/touch-action: none;/);
  });
});

type Listener = (event: never) => void;
type TouchPoint = { identifier: number; clientX: number; clientY: number; target: FakeNode };

/** Just enough of an element for the panel: attributes, a tree, form values and bubbling events. */
class FakeNode {
  hidden = false;
  checked = false;
  value = "";
  textContent = "";
  style: Record<string, string> = {};
  parent: FakeNode | null = null;
  tag: string;
  attributes: Map<string, string>;
  children: FakeNode[];
  listeners = new Map<string, Set<Listener>>();

  constructor(tag: string, attributes: Record<string, string> = {}, children: FakeNode[] = []) {
    this.tag = tag;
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
  matches(selector: string) {
    if (selector === this.tag) return true;
    const [, name, value] = selector.match(/^\[([\w-]+)="([^"]*)"\]$/) ?? [];
    return Boolean(name) && this.attributes.get(name ?? "") === value;
  }
  closest(selector: string): FakeNode | null {
    return this.matches(selector) ? this : (this.parent?.closest(selector) ?? null);
  }
  contains(node: FakeNode | null) {
    for (let at = node; at; at = at.parent) if (at === this) return true;
    return false;
  }
  querySelectorAll(selector: string): FakeNode[] {
    return this.children.flatMap((child) => [
      ...(child.matches(selector) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  addEventListener(type: string, listener: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)?.add(listener);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }
  /** Fires at this node and bubbles up. Returns the event, to see whether it was cancelled. */
  fire(type: string, extra: object = {}) {
    const event = {
      type,
      target: this as FakeNode,
      cancelable: true,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      ...extra,
    };
    for (let at: FakeNode | null = this; at; at = at.parent) {
      for (const listener of [...(at.listeners.get(type) ?? [])]) listener(event as never);
    }
    return event;
  }
  get listenerCount(): number {
    const own = [...this.listeners.values()].reduce((total, set) => total + set.size, 0);
    return this.children.reduce((total, child) => total + child.listenerCount, own);
  }
}

function panelFixture(storage = memoryStorage()) {
  const node = (tag: string, attributes: Record<string, string> = {}, children: FakeNode[] = []) =>
    new FakeNode(tag, attributes, children);
  const radio = (value: string) => {
    const input = node("input", { "data-scroll": "mode", value });
    input.value = value;
    return input;
  };
  const twoFingers = radio("gap");
  const threeFingers = radio("three");
  const slider = node("input", { "data-scroll": "gap" });
  const gapValue = node("output", { "data-scroll": "gap-value" });
  const hint = node("span");
  const dot = node("span");
  const preview = node("div", { "data-scroll": "gap-preview" }, [dot, node("span")]);
  const strip = node("div", { "data-scroll": "gap-strip" }, [hint, preview]);
  const reset = node("button", { "data-scroll": "reset" });
  const closePinch = node("input", { "data-scroll": "close-pinch" });
  const gapSettings = node("div", { "data-scroll": "gap-settings" }, [
    node("label", {}, [closePinch]),
    node("div", { "data-scroll": "gap-row" }, [node("label"), slider, gapValue]),
    node("div", { "data-scroll": "measure-row" }, [strip, reset]),
  ]);
  const panel = node("section", {}, [
    node("label", {}, [twoFingers]),
    gapSettings,
    node("label", {}, [threeFingers]),
  ]);

  const settings = createGestureSettings({ storage: () => storage });
  const heard: unknown[] = [];
  settings.subscribe((next) => heard.push(next));
  const pageAttributes = new Map<string, string>();
  const root = { setAttribute: (name: string, value: string) => pageAttributes.set(name, value) };
  const attached = attachGestureSettingsPanel({ panel, settings, root });

  const point = (identifier: number, x: number, target: FakeNode = strip): TouchPoint => ({
    identifier,
    clientX: x,
    clientY: 400,
    target,
  });
  /** Two fingers this far apart land on the strip, together or one after the other, then lift. */
  const land = (distance: number, { oneByOne = false } = {}) => {
    const fingers = [point(1, 100), point(2, 100 + distance, dot)];
    if (oneByOne) {
      strip.fire("touchstart", { touches: fingers.slice(0, 1) });
      dot.fire("touchstart", { touches: fingers });
    } else {
      strip.fire("touchstart", { touches: fingers });
    }
    strip.fire("touchend", { touches: [] });
  };
  const choose = (input: FakeNode) => {
    for (const item of [twoFingers, threeFingers]) item.checked = item === input;
    input.fire("change");
  };
  const slide = (value: number) => {
    slider.value = String(value);
    slider.fire("input");
  };
  /** Ticks or unticks the box, as a tap on it does. */
  const toggleClosePinch = (checked: boolean) => {
    closePinch.checked = checked;
    closePinch.fire("change");
  };
  return {
    choose,
    closePinch,
    detach: attached.detach,
    gapSettings,
    gapValue,
    heard,
    hint,
    land,
    pageAttributes,
    panel,
    point,
    preview,
    reset,
    settings,
    slide,
    slider,
    storage,
    strip,
    threeFingers,
    toggleClosePinch,
    twoFingers,
  };
}

describe("the Scroll settings panel", () => {
  it("shows the saved settings, and the defaults with none", () => {
    const fresh = panelFixture();
    expect(fresh.twoFingers.checked).toBe(true);
    expect(fresh.threeFingers.checked).toBe(false);
    expect(fresh.gapSettings.hidden).toBe(false);
    expect(fresh.slider.value).toBe("120");
    expect(fresh.gapValue.textContent).toBe("120 px");
    // The dots are always there, the gap apart.
    expect(fresh.preview.hidden).toBe(false);
    expect(fresh.preview.style.width).toBe("120px");
    expect(fresh.pageAttributes.get("data-scroll-with")).toBe("gap");
    const kept = panelFixture(saved({ mode: "three", gapPx: 160 }));
    expect(kept.threeFingers.checked).toBe(true);
    expect(kept.twoFingers.checked).toBe(false);
    // The gap, its strip and Reset belong to the first choice only.
    expect(kept.gapSettings.hidden).toBe(true);
    expect(kept.slider.value).toBe("160");
    expect(kept.preview.style.width).toBe("160px");
    expect(kept.pageAttributes.get("data-scroll-with")).toBe("three");
  });

  it("saves the choice at once, and a live recognizer follows it", () => {
    const { choose, gapSettings, pageAttributes, settings, storage, threeFingers, twoFingers } =
      panelFixture();
    const events: GestureEvent[] = [];
    const gestures = createGestureRecognizer({
      zoomRatio: () => 1,
      emit: (event) => events.push(event),
      settings: settings.get,
    });
    const swipeUp = () => {
      events.length = 0;
      gestures.touchStart([
        { id: 1, x: 100, y: 300 },
        { id: 2, x: 150, y: 300 },
      ]);
      gestures.touchMove([
        { id: 1, x: 100, y: 240 },
        { id: 2, x: 150, y: 240 },
      ]);
      gestures.touchEnd([]);
      return events.map((event) => event.type);
    };
    expect(swipeUp()).toEqual(["scroll", "scrollEnd"]);
    choose(threeFingers);
    expect(settings.get()).toEqual({ mode: "three", gapPx: 120, closePinch: true });
    expect(JSON.parse(storage.items.get(GESTURE_SETTINGS.STORAGE_KEY) ?? "{}")).toEqual({
      mode: "three",
      gapPx: 120,
      closePinch: true,
    });
    expect(gapSettings.hidden).toBe(true);
    expect(pageAttributes.get("data-scroll-with")).toBe("three");
    expect(swipeUp()).toEqual(["view"]);
    choose(twoFingers);
    expect(gapSettings.hidden).toBe(false);
    expect(swipeUp()).toEqual(["scroll", "scrollEnd"]);
  });

  it("saves the gap as the slider moves, draws it, and a live recognizer follows it", () => {
    const { gapValue, preview, settings, slide, storage } = panelFixture();
    const events: GestureEvent[] = [];
    const gestures = createGestureRecognizer({
      zoomRatio: () => 1,
      emit: (event) => events.push(event),
      settings: settings.get,
    });
    const swipeUp = () => {
      events.length = 0;
      gestures.touchStart([
        { id: 1, x: 100, y: 300 },
        { id: 2, x: 240, y: 300 },
      ]);
      gestures.touchMove([
        { id: 1, x: 100, y: 240 },
        { id: 2, x: 240, y: 240 },
      ]);
      gestures.touchEnd([]);
      return events.map((event) => event.type);
    };
    // 140 px apart is beyond the default gap, so it moves the view.
    expect(swipeUp()).toEqual(["view"]);
    slide(160);
    expect(settings.get()).toEqual({ mode: "gap", gapPx: 160, closePinch: true });
    expect(gapValue.textContent).toBe("160 px");
    expect(preview.style.width).toBe("160px");
    expect(storage.items.get(GESTURE_SETTINGS.STORAGE_KEY)).toBe(
      '{"mode":"gap","gapPx":160,"closePinch":true}',
    );
    expect(swipeUp()).toEqual(["scroll", "scrollEnd"]);
  });

  it("sets the gap from each landing on the strip: the last five's average, plus a quarter", () => {
    const { gapValue, heard, land, preview, settings, slider, storage } = panelFixture();
    land(96);
    // 96 × 1.25 = 120, the default, so nothing changes.
    expect(heard).toEqual([]);
    land(64);
    // (96 + 64) / 2 × 1.25 = 100.
    expect(settings.get().gapPx).toBe(100);
    expect(slider.value).toBe("100");
    expect(gapValue.textContent).toBe("100 px");
    expect(preview.style.width).toBe("100px");
    expect(storage.items.get(GESTURE_SETTINGS.STORAGE_KEY)).toBe(
      '{"mode":"gap","gapPx":100,"closePinch":true}',
    );
    land(50, { oneByOne: true });
    land(70);
    land(70);
    // (96 + 64 + 50 + 70 + 70) / 5 × 1.25 = 87.5, on the slider's steps 88.
    expect(settings.get().gapPx).toBe(88);
    land(30);
    // The first, 96, is dropped: (64 + 50 + 70 + 70 + 30) / 5 × 1.25 = 71, on the steps 72.
    expect(settings.get().gapPx).toBe(72);
    expect(heard).toHaveLength(3);
    expect(createGestureSettings({ storage: () => storage }).get()).toEqual({
      mode: "gap",
      gapPx: 72,
      closePinch: true,
    });
  });

  it.each([
    ["the widest", [190, 200, 210], 200],
    ["the narrowest", [10, 20, 30], 40],
  ])("clamps a measured gap to %s the slider allows", (_name, distances, gapPx) => {
    const { land, settings } = panelFixture();
    for (const distance of distances) land(distance);
    expect(settings.get().gapPx).toBe(gapPx);
  });

  it("counts one landing per touch-down, when the second finger lands", () => {
    const { point, settings, strip } = panelFixture();
    strip.fire("touchstart", { touches: [point(1, 100)] });
    expect(settings.get().gapPx).toBe(120);
    strip.fire("touchstart", { touches: [point(1, 100), point(2, 164)] });
    // 64 × 1.25 = 80.
    expect(settings.get().gapPx).toBe(80);
    // A third finger, or one lifting and landing again, is the same landing.
    strip.fire("touchstart", { touches: [point(1, 100), point(2, 164), point(3, 300)] });
    strip.fire("touchend", { touches: [point(1, 100)] });
    strip.fire("touchstart", { touches: [point(1, 100), point(4, 140)] });
    expect(settings.get().gapPx).toBe(80);
    strip.fire("touchcancel", { touches: [] });
    strip.fire("touchstart", { touches: [point(1, 100), point(2, 196)] });
    // (64 + 96) / 2 × 1.25 = 100.
    expect(settings.get().gapPx).toBe(100);
  });

  it("counts nothing for one finger or three at once", () => {
    const { heard, point, strip } = panelFixture();
    strip.fire("touchstart", { touches: [point(1, 100)] });
    strip.fire("touchend", { touches: [] });
    strip.fire("touchstart", { touches: [point(1, 100), point(2, 150), point(3, 200)] });
    // Down to two by lifting is no landing either.
    strip.fire("touchend", { touches: [point(1, 100), point(2, 150)] });
    strip.fire("touchend", { touches: [] });
    expect(heard).toEqual([]);
  });

  it("counts only fingers on the strip", () => {
    const { heard, point, reset, strip } = panelFixture();
    strip.fire("touchstart", { touches: [point(1, 100), point(2, 196, reset)] });
    expect(heard).toEqual([]);
  });

  it("keeps every touch on the strip from the page, so it neither scrolls nor zooms", () => {
    const { hint, point, strip } = panelFixture();
    const fingers = [point(1, 100), point(2, 160, hint)];
    for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) {
      expect(hint.fire(type, { touches: fingers }).defaultPrevented, type).toBe(true);
    }
    expect(strip.fire("touchstart", { touches: fingers.slice(0, 1) }).defaultPrevented).toBe(true);
  });

  it.each([
    ["Reset", ({ reset }: ReturnType<typeof panelFixture>) => reset.fire("click"), 120],
    ["the slider", ({ slide }: ReturnType<typeof panelFixture>) => slide(140), 140],
  ])("starts the landings over after %s", (_name, setByHand, gapPx) => {
    const fixture = panelFixture(saved({ gapPx: 100 }));
    fixture.land(160);
    fixture.land(160);
    expect(fixture.settings.get().gapPx).toBe(200);
    setByHand(fixture);
    expect(fixture.settings.get().gapPx).toBe(gapPx);
    expect(fixture.gapValue.textContent).toBe(`${gapPx} px`);
    expect(fixture.preview.style.width).toBe(`${gapPx}px`);
    // Only the new landing counts: 48 × 1.25 = 60.
    fixture.land(48);
    expect(fixture.settings.get().gapPx).toBe(60);
  });

  it("ticks the close-finger pinch by default, and shows a saved choice", () => {
    const fresh = panelFixture();
    expect(fresh.closePinch.checked).toBe(true);
    expect(fresh.pageAttributes.get("data-close-pinch")).toBe("on");
    const kept = panelFixture(saved({ mode: "gap", gapPx: 120, closePinch: false }));
    expect(kept.closePinch.checked).toBe(false);
    // Help follows it.
    expect(kept.pageAttributes.get("data-close-pinch")).toBe("off");
    kept.toggleClosePinch(true);
    expect(kept.pageAttributes.get("data-close-pinch")).toBe("on");
    // Settings saved before the box existed have it ticked.
    expect(panelFixture(saved({ mode: "gap", gapPx: 100 })).closePinch.checked).toBe(true);
  });

  it("saves the close-finger pinch at once, and a live recognizer follows it", () => {
    const { closePinch, heard, settings, storage, toggleClosePinch } = panelFixture();
    const events: GestureEvent[] = [];
    const gestures = createGestureRecognizer({
      zoomRatio: () => 1,
      emit: (event) => events.push(event),
      settings: settings.get,
    });
    // Close fingers spreading apart as they move up.
    const spread = () => {
      events.length = 0;
      gestures.touchStart([
        { id: 1, x: 100, y: 300 },
        { id: 2, x: 150, y: 300 },
      ]);
      gestures.touchMove([
        { id: 1, x: 100, y: 240 },
        { id: 2, x: 230, y: 240 },
      ]);
      gestures.touchEnd([]);
      return events.map((event) => event.type);
    };
    expect(spread()).toEqual(["view"]);
    toggleClosePinch(false);
    expect(settings.get()).toEqual({ mode: "gap", gapPx: 120, closePinch: false });
    expect(JSON.parse(storage.items.get(GESTURE_SETTINGS.STORAGE_KEY) ?? "{}")).toEqual({
      mode: "gap",
      gapPx: 120,
      closePinch: false,
    });
    expect(spread()).toEqual(["scroll", "scrollEnd"]);
    toggleClosePinch(true);
    expect(closePinch.checked).toBe(true);
    expect(spread()).toEqual(["view"]);
    expect(heard).toHaveLength(2);
  });

  it("follows a change made elsewhere", () => {
    const { preview, settings, slider, threeFingers } = panelFixture();
    settings.set({ mode: "three", gapPx: 100 });
    expect(threeFingers.checked).toBe(true);
    expect(slider.value).toBe("100");
    expect(preview.style.width).toBe("100px");
  });

  it("removes itself on detach", () => {
    const { detach, land, panel, settings } = panelFixture();
    detach();
    expect(panel.listenerCount).toBe(0);
    land(160);
    expect(settings.get().gapPx).toBe(120);
  });
});

describe("keeping the settings with the app", () => {
  type MessageListener = (event: { source: unknown; data: unknown }) => void;

  function memoryFixture(storage = memoryStorage()) {
    const panel = panelFixture(storage);
    const parentTarget = { postMessage: vi.fn() };
    let listener: MessageListener | undefined;
    const windowTarget = {
      addEventListener: (_type: string, next: MessageListener) => {
        listener = next;
      },
      removeEventListener: () => {
        listener = undefined;
      },
    };
    const memory = attachGestureSettingsMemory(panel.settings, { windowTarget, parentTarget });
    const told = () => parentTarget.postMessage.mock.calls.map(([message]) => message);
    const send = (data: unknown, source: unknown = parentTarget) => listener?.({ source, data });
    return { ...panel, listening: () => listener !== undefined, memory, parentTarget, send, told };
  }

  it("says it can take the app's copy back", () => {
    const { parentTarget, told } = memoryFixture();
    expect(told()).toEqual([{ rakazoScreenGesturesSupported: true }]);
    expect(parentTarget.postMessage).toHaveBeenCalledWith(
      { rakazoScreenGesturesSupported: true },
      "*",
    );
  });

  it("tells the app each change the person makes, and nothing for no change", () => {
    const { choose, land, slide, threeFingers, told } = memoryFixture();
    slide(100);
    slide(100);
    // A landing 80 px apart measures 100, the gap already set; one 64 px apart measures 80.
    land(80);
    slide(100);
    land(64);
    choose(threeFingers);
    expect(told().slice(1)).toEqual([
      { rakazoScreenGestures: { mode: "gap", gapPx: 100, closePinch: true } },
      { rakazoScreenGestures: { mode: "gap", gapPx: 80, closePinch: true } },
      { rakazoScreenGestures: { mode: "three", gapPx: 80, closePinch: true } },
    ]);
  });

  it("applies the app's copy at once, to the gestures and the open panel, and does not tell it back", () => {
    const { gapSettings, gapValue, send, settings, slider, storage, threeFingers, told } =
      memoryFixture();
    const events: GestureEvent[] = [];
    const gestures = createGestureRecognizer({
      zoomRatio: () => 1,
      emit: (event) => events.push(event),
      settings: settings.get,
    });
    send({ rakazoScreenGesturesRestore: { mode: "three", gapPx: 120 } });
    expect(settings.get()).toEqual({ mode: "three", gapPx: 120, closePinch: true });
    expect(threeFingers.checked).toBe(true);
    expect(gapSettings.hidden).toBe(true);
    expect(slider.value).toBe("120");
    expect(gapValue.textContent).toBe("120 px");
    gestures.touchStart([
      { id: 1, x: 100, y: 300 },
      { id: 2, x: 150, y: 300 },
    ]);
    gestures.touchMove([
      { id: 1, x: 100, y: 240 },
      { id: 2, x: 150, y: 240 },
    ]);
    gestures.touchEnd([]);
    expect(events.map((event) => event.type)).toEqual(["view"]);
    // Kept here too, where storage works, and never echoed as a change.
    expect(JSON.parse(storage.items.get(GESTURE_SETTINGS.STORAGE_KEY) ?? "{}")).toEqual({
      mode: "three",
      gapPx: 120,
      closePinch: true,
    });
    expect(told()).toEqual([{ rakazoScreenGesturesSupported: true }]);
  });

  it("wins over what this page had saved, and the person's next change is told again", () => {
    const { send, settings, slide, told } = memoryFixture(saved({ mode: "gap", gapPx: 60 }));
    send({ rakazoScreenGesturesRestore: { mode: "gap", gapPx: 140 } });
    expect(settings.get()).toEqual({ mode: "gap", gapPx: 140, closePinch: true });
    slide(100);
    expect(told().slice(1)).toEqual([
      { rakazoScreenGestures: { mode: "gap", gapPx: 100, closePinch: true } },
    ]);
  });

  it("tells the app the close-finger pinch, and takes back the app's copy of it", () => {
    const { closePinch, send, settings, toggleClosePinch, told } = memoryFixture();
    toggleClosePinch(false);
    expect(told().slice(1)).toEqual([
      { rakazoScreenGestures: { mode: "gap", gapPx: 120, closePinch: false } },
    ]);
    send({ rakazoScreenGesturesRestore: { mode: "gap", gapPx: 120, closePinch: true } });
    expect(settings.get().closePinch).toBe(true);
    expect(closePinch.checked).toBe(true);
    // An app that kept settings before the box existed leaves this page's own choice alone.
    toggleClosePinch(false);
    send({ rakazoScreenGesturesRestore: { mode: "three", gapPx: 100 } });
    expect(settings.get()).toEqual({ mode: "three", gapPx: 100, closePinch: false });
    send({ rakazoScreenGesturesRestore: { mode: "three", gapPx: 100, closePinch: "yes" } });
    expect(settings.get().closePinch).toBe(false);
  });

  it("takes them back only from its parent", () => {
    const { send, settings } = memoryFixture();
    send({ rakazoScreenGesturesRestore: { mode: "three", gapPx: 120 } }, {});
    send({ rakazoScreenGesturesRestore: { mode: "three", gapPx: 120 } }, null);
    expect(settings.get()).toEqual(DEFAULT_GESTURE_SETTINGS);
  });

  it("checks and clamps what it is given, keeping its own value for anything invalid", () => {
    const { send, settings, slider, told } = memoryFixture(saved({ mode: "gap", gapPx: 100 }));
    send({ rakazoScreenGesturesRestore: { mode: "gap", gapPx: 999 } });
    expect(settings.get()).toEqual({ mode: "gap", gapPx: 200, closePinch: true });
    expect(slider.value).toBe("200");
    send({ rakazoScreenGesturesRestore: { mode: "gap", gapPx: 87 } });
    expect(settings.get().gapPx).toBe(88);
    send({ rakazoScreenGesturesRestore: { mode: "four", gapPx: Number.NaN } });
    send({ rakazoScreenGesturesRestore: { mode: "three", gapPx: "120" } });
    expect(settings.get()).toEqual({ mode: "three", gapPx: 88, closePinch: true });
    for (const data of [null, "text", { rakazoScreenGesturesRestore: "three" }, {}]) send(data);
    expect(settings.get()).toEqual({ mode: "three", gapPx: 88, closePinch: true });
    expect(told()).toEqual([{ rakazoScreenGesturesSupported: true }]);
  });

  it("stops on detach", () => {
    const { listening, memory, slide, told } = memoryFixture();
    memory.detach();
    expect(listening()).toBe(false);
    slide(160);
    expect(told()).toEqual([{ rakazoScreenGesturesSupported: true }]);
  });

  it("does nothing on a page with no parent, as in the phone app, where storage works", () => {
    const settings = createGestureSettings({ storage: () => memoryStorage() });
    const top = { addEventListener: vi.fn(), removeEventListener: vi.fn(), postMessage: vi.fn() };
    attachGestureSettingsMemory(settings, { windowTarget: top, parentTarget: top });
    settings.set({ mode: "three" });
    expect(top.addEventListener).not.toHaveBeenCalled();
    expect(top.postMessage).not.toHaveBeenCalled();
  });

  it("survives a parent that has gone", () => {
    const settings = createGestureSettings({ storage: () => memoryStorage() });
    const parentTarget = {
      postMessage: () => {
        throw new Error("gone");
      },
    };
    const windowTarget = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
    const attach = () => attachGestureSettingsMemory(settings, { windowTarget, parentTarget });
    expect(attach).not.toThrow();
    expect(() => settings.set({ mode: "three" })).not.toThrow();
  });
});
