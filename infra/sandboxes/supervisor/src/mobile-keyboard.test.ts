import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  attachMobileKeyboard,
  attachMobileTrackpad,
  isTouchBrowser,
  mobileInputChanges,
} from "../../computer/mobile-keyboard.js";
import { COMPUTER_IMAGE_CONTEXT_FILES } from "./computer-spec.js";

type TouchLike = { identifier: number; clientX: number; clientY: number };
type TouchEventLike = {
  changedTouches: TouchLike[];
  touches: TouchLike[];
  preventDefault: () => void;
  stopPropagation: () => void;
  defaultPrevented: boolean;
};

/** A fake noVNC surface: a 200x100 canvas at (0,100) inside a 200x300 free area. */
function trackpadFixture() {
  // The surface's zoom transform moves both boxes, as a browser would.
  const style = { transform: "", transformOrigin: "" };
  const transform = (): [number, number, number] => {
    const match = style.transform.match(/translate\((.+)px, (.+)px\) scale\((.+)\)/);
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : [0, 0, 1];
  };
  const box = (top: number, height: number) => {
    const [x, y, zoom] = transform();
    const rect = { left: x, top: y + top * zoom, width: 200 * zoom, height: height * zoom };
    return { ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height };
  };
  const viewListeners = new Map<string, (event: unknown) => void>();
  const viewControls = {
    hidden: true,
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      viewListeners.set(type, listener),
    removeEventListener: () => {},
  };
  const view = (action: string) =>
    viewListeners.get("click")?.({
      target: { closest: () => ({ dataset: { view: action } }) },
    });
  const listeners = new Map<string, (event: TouchEventLike) => void>();
  const buttonListeners = new Map<string, () => void>();
  const mouseEvents: { type: string; clientX: number; clientY: number; button?: number }[] = [];
  const wheelDeltas: number[] = [];
  const pointer = {
    hidden: true,
    style: { transform: "" },
    toggleAttribute(name: string, hidden: boolean) {
      if (name === "hidden") this.hidden = hidden;
    },
  };
  const overlay = {
    style: { display: "none" },
    events: [] as string[],
    dispatchEvent(event: { type: string }) {
      this.events.push(event.type);
      this.style.display = "none";
      return true;
    },
  };
  const canvas = {
    getBoundingClientRect: () => box(100, 100),
    dispatchEvent: (event: {
      type: string;
      clientX: number;
      clientY: number;
      button?: number;
      deltaY?: number;
    }) => {
      if (event.type === "wheel") {
        wheelDeltas.push(event.deltaY ?? 0);
        return true;
      }
      const { type, clientX, clientY, button } = event;
      mouseEvents.push({ type, clientX, clientY, ...(button ? { button } : {}) });
      if (event.type === "mousedown") overlay.style.display = "";
      return true;
    },
  };
  const surface = {
    addEventListener: (type: string, listener: (event: TouchEventLike) => void) =>
      listeners.set(type, listener),
    removeEventListener: () => {},
    querySelector: () => canvas,
    classList: { toggle: () => {}, remove: () => {} },
    style,
    clientWidth: 200,
    clientHeight: 300,
    getBoundingClientRect: () => box(0, 300),
  };
  const button = {
    hidden: true,
    addEventListener: (type: string, listener: () => void) => buttonListeners.set(type, listener),
    removeEventListener: () => {},
    setAttribute: () => {},
    classList: { toggle: () => {} },
  };
  const rfb = { viewOnly: false, showDotCursor: false };
  // noVNC's mouse capture overlay is shown after a mousedown and must receive the mouseup.
  const documentTarget = {
    getElementById: (id: string) => (id === "noVNC_mouse_capture_elem" ? overlay : null),
  };
  const detach = attachMobileTrackpad(rfb, {
    button,
    surface,
    pointer,
    viewControls,
    documentTarget,
    sensitivity: 1,
  });
  const touch = (
    type: string,
    identifier: number,
    clientX: number,
    clientY: number,
    others: TouchLike[] = [],
    batched: TouchLike[] = [],
    targetTouches?: TouchLike[],
  ) => {
    const changed = [{ identifier, clientX, clientY }, ...batched];
    const event: TouchEventLike = {
      ...(targetTouches ? { targetTouches } : {}),
      changedTouches: changed,
      touches: type === "touchend" || type === "touchcancel" ? others : [...changed, ...others],
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation: () => {},
    };
    listeners.get(type)?.(event);
    return event;
  };
  const toggle = () => buttonListeners.get("click")?.();
  return {
    touch,
    canvas,
    toggle,
    view,
    viewControls,
    style,
    mouseEvents,
    wheelDeltas,
    pointer,
    overlay,
    detach,
  };
}

function preventableEvent(target: unknown) {
  return {
    target,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
}

function keyButton(name: string) {
  const attributes = new Map<string, string>([
    ["data-key", name],
    ["aria-pressed", "false"],
  ]);
  const classes = new Set<string>();
  return {
    getAttribute: (attr: string) => attributes.get(attr) ?? null,
    setAttribute: (attr: string, value: string) => attributes.set(attr, value),
    classList: {
      toggle: (className: string, on: boolean) => {
        if (on) classes.add(className);
        else classes.delete(className);
      },
    },
    classes,
  };
}

function keyboardFixture(
  overrides: { pasteText?: (text: string) => boolean; nativeKeys?: boolean; keyBar?: boolean } = {},
) {
  const inputListeners = new Map<string, (event: object) => void>();
  const rootListeners = new Map<string, (event: ReturnType<typeof preventableEvent>) => void>();
  const keyBarListeners = new Map<string, (event: object) => void>();
  const keys: Array<[number, string?, boolean?]> = [];
  const pasteButton = {};
  const buttons = overrides.keyBar
    ? ["Escape", "Tab", "Control", "ArrowLeft", "ArrowDown", "ArrowUp", "ArrowRight"].map(keyButton)
    : [];
  const keyBar = overrides.keyBar
    ? {
        hidden: true,
        contains: (target: unknown) => buttons.includes(target as (typeof buttons)[number]),
        addEventListener: (type: string, listener: (event: object) => void) =>
          keyBarListeners.set(type, listener),
        removeEventListener: () => {},
        querySelector: (selector: string) =>
          buttons.find((button) => selector.includes(`"${button.getAttribute("data-key")}"`)) ??
          null,
      }
    : undefined;
  const button = {
    hidden: true,
    parentElement: { contains: (target: unknown) => target === pasteButton },
    addEventListener: () => {},
    removeEventListener: () => {},
    setAttribute: () => {},
    classList: { toggle: () => {} },
    contains: () => false,
  };
  const inputAttributes = new Map([["aria-hidden", "true"]]);
  let inputValue = "";
  const input = {
    get value() {
      return inputValue;
    },
    set value(value: string) {
      inputValue = value;
      this.selectionStart = value.length;
      this.selectionEnd = value.length;
    },
    selectionStart: null as number | null,
    selectionEnd: null as number | null,
    attributes: inputAttributes,
    setAttribute: (name: string, value: string) => inputAttributes.set(name, value),
    removeAttribute: (name: string) => inputAttributes.delete(name),
    addEventListener: (type: string, listener: (event: object) => void) =>
      inputListeners.set(type, listener),
    removeEventListener: (type: string) => inputListeners.delete(type),
    focus: () => {},
    blur: () => {},
    setSelectionRange(start: number, end: number) {
      this.selectionStart = start;
      this.selectionEnd = end;
    },
  };
  const documentTarget = {
    activeElement: input as unknown,
    addEventListener: (type: string, listener: (event: object) => void) =>
      inputListeners.set(`document:${type}`, listener),
    removeEventListener: (type: string) => inputListeners.delete(`document:${type}`),
    documentElement: {
      style: { setProperty: () => {}, removeProperty: () => {} },
      classList: { toggle: () => {}, remove: () => {} },
      addEventListener: (
        type: string,
        listener: (event: ReturnType<typeof preventableEvent>) => void,
      ) => rootListeners.set(type, listener),
      removeEventListener: () => {},
    },
  };
  const rfb = {
    viewOnly: false,
    focusOnClick: true,
    sendKey: (keysym: number, code?: string, down?: boolean) => keys.push([keysym, code, down]),
  };
  let keyboard: Keyboard | undefined;
  class Keyboard {
    onkeyevent: ((keysym: number, code: string, down: boolean) => void) | null = null;
    constructor() {
      keyboard = this;
    }
    grab() {}
    ungrab() {}
  }
  const pasteText = overrides.pasteText;
  const windowTarget: {
    __autobotsNativeKeys: boolean;
    autobotsComputerKeyboard?: {
      run: (command: {
        type: string;
        name?: string;
        text?: string;
        control?: boolean;
        count?: number;
      }) => void;
    };
  } = { __autobotsNativeKeys: overrides.nativeKeys === true };
  const detach = attachMobileKeyboard(rfb, {
    button,
    input,
    keyBar,
    Keyboard,
    backspaceKeysym: 0xff08,
    lookupKeysym: (codePoint: number) => codePoint,
    documentTarget,
    windowTarget,
    pasteText,
  });
  return {
    input,
    inputListeners,
    keys,
    pasteText,
    rootListeners,
    pasteButton,
    documentTarget,
    button,
    keyBar,
    keyBarListeners,
    buttons,
    keyboard,
    windowTarget,
    detach,
  };
}

describe("mobile computer keyboard", () => {
  it("translates inserted and deleted text", () => {
    expect(mobileInputChanges("___", "___a", 4)).toEqual({
      backspaces: 0,
      text: "a",
    });
    expect(mobileInputChanges("___", "hi___", 2)).toEqual({
      backspaces: 0,
      text: "hi",
    });
    expect(mobileInputChanges("___a", "___", 3)).toEqual({
      backspaces: 1,
      text: "",
    });
  });

  it("ignores an unchanged suffix after an edit at a moved caret", () => {
    expect(mobileInputChanges("___hello", "___hexllo", 6)).toEqual({ backspaces: 0, text: "x" });
    expect(mobileInputChanges("___hello", "___hllo", 4)).toEqual({ backspaces: 1, text: "" });
    expect(mobileInputChanges("___😀ok", "___😁ok", 5)).toEqual({ backspaces: 1, text: "😁" });
    expect(mobileInputChanges("___", "____", 2)).toEqual({ backspaces: 0, text: "_" });
    expect(mobileInputChanges("___", "___a", null)).toEqual({ backspaces: 0, text: "a" });
  });

  it("returns a moved caret or selected range to the end without sending keys", () => {
    const { input, inputListeners, keys, detach } = keyboardFixture();
    for (const [start, end] of [
      [96, 96],
      [90, 95],
      [99, 99],
    ] as const) {
      input.setSelectionRange(start, end);
      inputListeners.get("document:selectionchange")?.({});
      expect([input.selectionStart, input.selectionEnd]).toEqual([99, 99]);
    }
    expect(keys).toEqual([]);
    detach();
    expect(inputListeners.has("document:selectionchange")).toBe(false);
  });

  it("leaves selections alone while another field is focused or an IME is composing", () => {
    const { input, inputListeners, documentTarget, keys } = keyboardFixture();
    documentTarget.activeElement = {};
    input.setSelectionRange(96, 96);
    inputListeners.get("document:selectionchange")?.({});
    expect(input.selectionStart).toBe(96);
    documentTarget.activeElement = input;
    inputListeners.get("compositionstart")?.({});
    inputListeners.get("document:selectionchange")?.({});
    expect(input.selectionStart).toBe(96);
    inputListeners.get("compositionend")?.({});
    inputListeners.get("document:selectionchange")?.({});
    expect(input.selectionStart).toBe(99);
    expect(keys).toEqual([]);
  });

  it("sends only the edit when input arrives before the caret correction, then keeps typing", () => {
    const { input, inputListeners, keys } = keyboardFixture();
    const seed = input.value;
    input.value = `${seed.slice(0, 96)}x___`;
    input.setSelectionRange(97, 97);
    inputListeners.get("input")?.({ target: input, inputType: "insertText" });
    expect(keys).toEqual([[120, undefined, undefined]]);
    expect(input.value).toBe(`${seed}x`);
    expect([input.selectionStart, input.selectionEnd]).toEqual([100, 100]);
    input.value += "y";
    input.setSelectionRange(101, 101);
    inputListeners.get("input")?.({ target: input, inputType: "insertText" });
    expect(keys).toEqual([
      [120, undefined, undefined],
      [121, undefined, undefined],
    ]);
    input.value = input.value.slice(0, -1);
    input.setSelectionRange(100, 100);
    inputListeners.get("input")?.({ target: input, inputType: "deleteContentBackward" });
    expect(keys.at(-1)).toEqual([0xff08, "Backspace", undefined]);
  });

  it("moves a middle deletion to the remote end without retyping its suffix", () => {
    const { input, inputListeners, keys } = keyboardFixture();
    const seed = input.value;
    input.value += "hello";
    inputListeners.get("input")?.({ target: input, inputType: "insertText" });
    keys.length = 0;
    input.value = `${seed}hllo`;
    input.setSelectionRange(seed.length + 1, seed.length + 1);
    inputListeners.get("input")?.({ target: input, inputType: "deleteContentBackward" });
    expect(keys).toEqual([[0xff08, "Backspace", undefined]]);
    expect(input.value).toBe(`${seed}hell`);
    expect(input.selectionStart).toBe(input.value.length);
  });

  it("replaces an emoji at a moved caret and preserves code points in the next deletion", () => {
    const { input, inputListeners, keys } = keyboardFixture();
    const seed = input.value;
    input.value += "😀ok";
    inputListeners.get("input")?.({ target: input, inputType: "insertText" });
    keys.length = 0;
    input.value = `${seed}😁ok`;
    input.setSelectionRange(seed.length + 2, seed.length + 2);
    inputListeners.get("input")?.({ target: input, inputType: "insertText" });
    expect(keys).toEqual([
      [0xff08, "Backspace", undefined],
      [0x1f601, undefined, undefined],
    ]);
    expect(input.value).toBe(`${seed}😀o😁`);
    input.value = `${seed}😀o`;
    inputListeners.get("input")?.({ target: input, inputType: "deleteContentBackward" });
    expect(keys.at(-1)).toEqual([0xff08, "Backspace", undefined]);
    expect(keys).toHaveLength(3);
  });

  it("does not move the caret during composing input, then aligns it when composition ends", () => {
    const { input, inputListeners, keys } = keyboardFixture();
    const seed = input.value;
    inputListeners.get("compositionstart")?.({});
    input.value = `${seed.slice(1)}か_`;
    input.setSelectionRange(seed.length, seed.length);
    inputListeners.get("input")?.({ target: input, isComposing: true });
    inputListeners.get("document:selectionchange")?.({});
    expect(input.value).toBe(`${seed.slice(1)}か_`);
    expect(input.selectionStart).toBe(seed.length);
    inputListeners.get("compositionend")?.({});
    expect(input.value).toBe(`${seed}か`);
    expect(input.selectionStart).toBe(input.value.length);
    input.value = seed;
    inputListeners.get("input")?.({ target: input, inputType: "deleteContentBackward" });
    expect(keys).toEqual([
      [0x304b, undefined, undefined],
      [0xff08, "Backspace", undefined],
    ]);
  });

  it("replaces corrected text instead of duplicating it", () => {
    expect(mobileInputChanges("___teh", "___the", 6)).toEqual({
      backspaces: 2,
      text: "he",
    });
  });

  it("counts an emoji as one Backspace and keeps a replaced emoji whole", () => {
    expect(mobileInputChanges("___😀", "___", 3)).toEqual({
      backspaces: 1,
      text: "",
    });
    expect(mobileInputChanges("___ab😀", "___ab")).toEqual({
      backspaces: 1,
      text: "",
    });
    expect(mobileInputChanges("___😀", "___😁", 5)).toEqual({
      backspaces: 1,
      text: "😁",
    });
    expect(mobileInputChanges("___a😀", "___a😁")).toEqual({
      backspaces: 1,
      text: "😁",
    });
    expect(mobileInputChanges("___", "___😀")).toEqual({
      backspaces: 0,
      text: "😀",
    });
  });

  it("only enables the control in touch browsers", () => {
    expect(isTouchBrowser({ maxTouchPoints: 1 }, {})).toBe(true);
    expect(isTouchBrowser({ maxTouchPoints: 0 }, { ontouchstart: null })).toBe(true);
    expect(isTouchBrowser({ maxTouchPoints: 0 }, {})).toBe(false);
  });

  it("starts in trackpad mode and toggles back to direct touch", () => {
    const listeners = new Map<string, () => void>();
    const classes = new Set<string>();
    const button = {
      hidden: true,
      addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
      removeEventListener: () => {},
      setAttribute: () => {},
      classList: {
        toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)),
      },
    };
    const surface = {
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
      classList: { toggle: () => {}, remove: () => {} },
      style: {},
    };
    const detach = attachMobileTrackpad(
      { viewOnly: false },
      { button, surface, documentTarget: {} },
    );
    expect(button.hidden).toBe(false);
    expect(classes.has("active")).toBe(true);
    listeners.get("click")?.();
    expect(classes.has("active")).toBe(false);
    detach();
  });

  it("turns the trackpad off for a moving mouse but not a still browser move", () => {
    const classes = new Set<string>();
    const surfaceListeners = new Map<string, (event: object) => void>();
    const button = {
      hidden: true,
      addEventListener: () => {},
      removeEventListener: () => {},
      setAttribute: () => {},
      classList: {
        toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)),
      },
    };
    const surface = {
      addEventListener: (type: string, listener: (event: object) => void) =>
        surfaceListeners.set(type, listener),
      removeEventListener: () => {},
      querySelector: () => null,
      classList: { toggle: () => {}, remove: () => {} },
      style: {},
    };
    const detach = attachMobileTrackpad(
      { viewOnly: false },
      { button, surface, documentTarget: {} },
    );
    const move = surfaceListeners.get("mousemove");
    move?.({ isTrusted: true, movementX: 0, movementY: 0 });
    move?.({ isTrusted: false, movementX: 4, movementY: 2 });
    expect(classes.has("active")).toBe(true);
    move?.({ isTrusted: true, movementX: 4, movementY: 2 });
    expect(classes.has("active")).toBe(false);
    detach();
  });

  it("ships and initializes the keyboard bridge in the computer image", () => {
    const root = path.resolve(import.meta.dirname, "../../computer");
    const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
    const embed = readFileSync(path.join(root, "embed.html"), "utf8");
    const start = readFileSync(path.join(root, "start.sh"), "utf8");
    expect(dockerfile).toMatch(/mobile-keyboard\.js/);
    expect(embed).toMatch(/attachMobileKeyboard/);
    expect(embed).toMatch(/mobile-keyboard-input/);
    expect(embed).toMatch(/aria-label="Remote computer keyboard input"\s+aria-hidden="true"/);
    expect(embed).toMatch(/attachMobilePaste/);
    expect(embed).toMatch(/mobile-paste/);
    expect(embed).toMatch(/attachMobileTrackpad/);
    expect(embed).toMatch(/mobile-trackpad/);
    expect(embed).toMatch(/mobile-keyboard-open #screen/);
    expect(embed).toMatch(/mobile-key-bar/);
    expect(embed).toMatch(/data-key="Escape"/);
    expect(embed).toMatch(/__autobotsNativeKeys/);
    expect(embed).toMatch(/--mobile-visual-height/);
    const keyboard = readFileSync(path.join(root, "mobile-keyboard.js"), "utf8");
    expect(keyboard).toMatch(/autobotsComputerKeyboard/);
    expect(keyboard).toMatch(/__autobotsNativeKeys/);
    expect(start).toMatch(/mobile-keyboard\.js/);
    expect(COMPUTER_IMAGE_CONTEXT_FILES).toContain("mobile-keyboard.js");
  });

  it("exposes the hidden keyboard field to screen readers only while it is open", () => {
    const { input, inputListeners } = keyboardFixture();
    expect(input.attributes.get("aria-hidden")).toBe("true");
    inputListeners.get("focus")?.({});
    expect(input.attributes.has("aria-hidden")).toBe(false);
    inputListeners.get("blur")?.({});
    expect(input.attributes.get("aria-hidden")).toBe("true");
  });

  it("pastes host clipboard text instead of typing an insertFromPaste", () => {
    const { input, inputListeners, keys, pasteText } = keyboardFixture({
      pasteText: vi.fn(() => true),
    });
    const seed = input.value;
    input.value = `${seed}from-phone`;
    inputListeners.get("input")?.({
      target: input,
      inputType: "insertFromPaste",
    });
    expect(pasteText).toHaveBeenCalledWith("from-phone");
    expect(keys).toEqual([]);
    expect(input.value).toBe(seed);
  });

  it("forwards typed text, Enter, and special keys through the native bridge", () => {
    const { input, inputListeners, keys, windowTarget, detach } = keyboardFixture();
    const seed = input.value;
    input.value = `${seed}a\n`;
    inputListeners.get("input")?.({ target: input, inputType: "insertText" });
    expect(keys).toEqual([
      [97, undefined, undefined],
      [0xff0d, "Enter", undefined],
    ]);
    windowTarget.autobotsComputerKeyboard?.run({ type: "key", name: "Escape" });
    windowTarget.autobotsComputerKeyboard?.run({ type: "key", name: "Tab" });
    windowTarget.autobotsComputerKeyboard?.run({ type: "key", name: "ArrowUp" });
    windowTarget.autobotsComputerKeyboard?.run({ type: "char", text: "c", control: true });
    expect(keys.slice(2)).toEqual([
      [0xff1b, "Escape", undefined],
      [0xff09, "Tab", undefined],
      [0xff52, "ArrowUp", undefined],
      [0xffe3, "ControlLeft", true],
      [99, undefined, true],
      [99, undefined, false],
      [0xffe3, "ControlLeft", false],
    ]);
    detach();
    expect(windowTarget.autobotsComputerKeyboard).toBeUndefined();
  });

  it("sends one Backspace for a deleted emoji and the whole new emoji for a replaced one", () => {
    const { input, inputListeners, keys } = keyboardFixture();
    const seed = input.value;
    input.value = `${seed}😀`;
    inputListeners.get("input")?.({ target: input, inputType: "insertText" });
    input.value = seed;
    inputListeners.get("input")?.({ target: input, inputType: "deleteContentBackward" });
    input.value = `${seed}😀`;
    inputListeners.get("input")?.({ target: input, inputType: "insertText" });
    input.value = `${seed}😁`;
    inputListeners.get("input")?.({ target: input, inputType: "insertText" });
    expect(keys).toEqual([
      [0x1f600, undefined, undefined],
      [0xff08, "Backspace", undefined],
      [0x1f600, undefined, undefined],
      [0xff08, "Backspace", undefined],
      [0x1f601, undefined, undefined],
    ]);
  });

  it("keeps the in-page keyboard hidden when the native app supplies keys", () => {
    const { button, keyBar, keys, windowTarget } = keyboardFixture({
      nativeKeys: true,
      keyBar: true,
    });
    expect(button.hidden).toBe(true);
    expect(keyBar?.hidden).toBe(true);
    windowTarget.autobotsComputerKeyboard?.run({ type: "key", name: "ArrowLeft" });
    expect(keys).toEqual([[0xff51, "ArrowLeft", undefined]]);
  });

  it("latches Ctrl on the key bar until the next key", () => {
    const { keys, keyBarListeners, buttons, input, inputListeners } = keyboardFixture({
      keyBar: true,
    });
    const control = buttons.find((item) => item.getAttribute("data-key") === "Control");
    keyBarListeners.get("click")?.({
      target: control,
      preventDefault() {},
    });
    expect(control?.getAttribute("aria-pressed")).toBe("true");
    const seed = input.value;
    input.value = `${seed}c`;
    inputListeners.get("input")?.({ target: input, inputType: "insertText" });
    expect(keys).toEqual([
      [0xffe3, "ControlLeft", true],
      [99, undefined, true],
      [99, undefined, false],
      [0xffe3, "ControlLeft", false],
    ]);
    expect(control?.getAttribute("aria-pressed")).toBe("false");
    keyBarListeners.get("click")?.({
      target: buttons.find((item) => item.getAttribute("data-key") === "Escape"),
      preventDefault() {},
    });
    expect(keys.at(-1)).toEqual([0xff1b, "Escape", undefined]);
  });

  it("holds a latched Ctrl around a key that noVNC sends on keydown, then clears it", () => {
    const { keys, keyBarListeners, buttons, input, inputListeners, keyboard } = keyboardFixture({
      keyBar: true,
    });
    const control = buttons.find((item) => item.getAttribute("data-key") === "Control");
    keyBarListeners.get("click")?.({ target: control, preventDefault() {} });
    keyboard?.onkeyevent?.(0xff0d, "Enter", true);
    keyboard?.onkeyevent?.(0xff0d, "Enter", false);
    expect(keys).toEqual([
      [0xffe3, "ControlLeft", true],
      [0xff0d, "Enter", true],
      [0xff0d, "Enter", false],
      [0xffe3, "ControlLeft", false],
    ]);
    expect(control?.getAttribute("aria-pressed")).toBe("false");
    const seed = input.value;
    input.value = `${seed}a`;
    inputListeners.get("input")?.({ target: input, inputType: "insertText" });
    expect(keys.slice(4)).toEqual([[97, undefined, undefined]]);
  });

  it("keeps a latched Ctrl through a modifier keydown until the next other key", () => {
    const { keys, keyBarListeners, buttons, keyboard } = keyboardFixture({ keyBar: true });
    const control = buttons.find((item) => item.getAttribute("data-key") === "Control");
    keyBarListeners.get("click")?.({ target: control, preventDefault() {} });
    keyboard?.onkeyevent?.(0xffe1, "ShiftLeft", true);
    keyboard?.onkeyevent?.(0xffe1, "ShiftLeft", false);
    expect(control?.getAttribute("aria-pressed")).toBe("true");
    expect(keys).toEqual([
      [0xffe1, "ShiftLeft", true],
      [0xffe1, "ShiftLeft", false],
    ]);
  });

  it("releases a Ctrl held for a keydown when the keyboard loses focus", () => {
    const { keys, keyBarListeners, buttons, keyboard, inputListeners } = keyboardFixture({
      keyBar: true,
    });
    const control = buttons.find((item) => item.getAttribute("data-key") === "Control");
    keyBarListeners.get("click")?.({ target: control, preventDefault() {} });
    keyboard?.onkeyevent?.(0xff0d, "Enter", true);
    inputListeners.get("blur")?.({});
    expect(keys).toEqual([
      [0xffe3, "ControlLeft", true],
      [0xff0d, "Enter", true],
      [0xffe3, "ControlLeft", false],
    ]);
    keyboard?.onkeyevent?.(0xff0d, "Enter", false);
    expect(keys.slice(3)).toEqual([[0xff0d, "Enter", false]]);
  });

  it("applies a latched Ctrl to a Backspace found by a deleting input", () => {
    const { keys, keyBarListeners, buttons, input, inputListeners } = keyboardFixture({
      keyBar: true,
    });
    const control = buttons.find((item) => item.getAttribute("data-key") === "Control");
    keyBarListeners.get("click")?.({ target: control, preventDefault() {} });
    input.value = input.value.slice(0, -1);
    inputListeners.get("input")?.({ target: input, inputType: "deleteContentBackward" });
    expect(keys).toEqual([
      [0xffe3, "ControlLeft", true],
      [0xff08, "Backspace", true],
      [0xff08, "Backspace", false],
      [0xffe3, "ControlLeft", false],
    ]);
    expect(control?.getAttribute("aria-pressed")).toBe("false");
  });

  it("lets sibling chrome controls receive taps while the keyboard is open", () => {
    const { rootListeners, pasteButton, documentTarget, input } = keyboardFixture();
    documentTarget.activeElement = input;
    const pasteTap = preventableEvent(pasteButton);
    rootListeners.get("pointerdown")?.(pasteTap);
    expect(pasteTap.defaultPrevented).toBe(false);
    const screenTap = preventableEvent({});
    rootListeners.get("pointerdown")?.(screenTap);
    expect(screenTap.defaultPrevented).toBe(true);
  });
});

describe("mobile trackpad touches", () => {
  const stubMouseEvent = () => {
    const events = globalThis as { MouseEvent?: unknown; WheelEvent?: unknown };
    const previous = { mouse: events.MouseEvent, wheel: events.WheelEvent };
    const Fake = class {
      type: string;
      clientX: number;
      clientY: number;
      button?: number;
      deltaY?: number;
      constructor(
        type: string,
        init: { clientX: number; clientY: number; button?: number; deltaY?: number },
      ) {
        this.type = type;
        this.clientX = init.clientX;
        this.clientY = init.clientY;
        this.button = init.button;
        this.deltaY = init.deltaY;
      }
    };
    events.MouseEvent = Fake;
    events.WheelEvent = Fake;
    return () => {
      events.MouseEvent = previous.mouse;
      events.WheelEvent = previous.wheel;
    };
  };

  const withTrackpad = (run: (fixture: ReturnType<typeof trackpadFixture>) => void) => {
    const restore = stubMouseEvent();
    try {
      const fixture = trackpadFixture();
      run(fixture);
      fixture.detach();
    } finally {
      restore();
    }
  };
  const mouseDowns = (fixture: ReturnType<typeof trackpadFixture>) =>
    fixture.mouseEvents.filter((event) => event.type === "mousedown");

  it("moves the pointer relative to a drag and clicks where it is on a tap", () => {
    withTrackpad((fixture) => {
      expect(fixture.mouseEvents.at(-1)).toEqual({ type: "mousemove", clientX: 100, clientY: 150 });
      const start = fixture.touch("touchstart", 1, 50, 250);
      expect(start.defaultPrevented).toBe(true);
      fixture.touch("touchmove", 1, 70, 260);
      fixture.touch("touchend", 1, 70, 260);
      expect(fixture.mouseEvents.at(-1)).toEqual({ type: "mousemove", clientX: 120, clientY: 160 });
      fixture.touch("touchstart", 2, 30, 280);
      const end = fixture.touch("touchend", 2, 30, 280);
      expect(end.defaultPrevented).toBe(true);
      expect(fixture.mouseEvents.at(-1)).toEqual({ type: "mousedown", clientX: 120, clientY: 160 });
      expect(fixture.overlay.events).toEqual(["mouseup"]);
      expect(fixture.overlay.style.display).toBe("none");
    });
  });

  it("keeps touches on the desktop relative, so the finger never clicks under itself", () => {
    withTrackpad((fixture) => {
      const start = fixture.touch("touchstart", 1, 40, 120);
      expect(start.defaultPrevented).toBe(true);
      fixture.touch("touchmove", 1, 50, 125);
      fixture.touch("touchend", 1, 50, 125);
      expect(mouseDowns(fixture)).toHaveLength(0);
      expect(fixture.mouseEvents.at(-1)).toEqual({ type: "mousemove", clientX: 110, clientY: 155 });
      fixture.touch("touchstart", 2, 10, 110);
      fixture.touch("touchend", 2, 10, 110);
      expect(mouseDowns(fixture)).toEqual([{ type: "mousedown", clientX: 110, clientY: 155 }]);
    });
  });

  it("draws the pointer at the cursor and hides it in direct touch", () => {
    withTrackpad((fixture) => {
      expect(fixture.pointer.hidden).toBe(false);
      expect(fixture.pointer.style.transform).toBe("translate(100px, 150px)");
      fixture.touch("touchstart", 1, 50, 250);
      fixture.touch("touchmove", 1, 60, 255);
      expect(fixture.pointer.style.transform).toBe("translate(110px, 155px)");
      fixture.toggle();
      expect(fixture.pointer.hidden).toBe(true);
      const start = fixture.touch("touchstart", 2, 40, 120);
      expect(start.defaultPrevented).toBe(false);
    });
  });

  it("keeps the pointer on the desktop", () => {
    withTrackpad((fixture) => {
      fixture.touch("touchstart", 1, 100, 250);
      fixture.touch("touchmove", 1, 400, 0);
      expect(fixture.mouseEvents.at(-1)).toEqual({ type: "mousemove", clientX: 199, clientY: 100 });
    });
  });

  it("scrolls with two fingers without moving or clicking", () => {
    withTrackpad((fixture) => {
      const first = { identifier: 1, clientX: 50, clientY: 250 };
      fixture.touch("touchstart", 1, 50, 250);
      fixture.touch("touchstart", 2, 90, 250, [first]);
      fixture.touch("touchmove", 2, 90, 190, [{ ...first, clientY: 190 }]);
      expect(fixture.wheelDeltas).toEqual([60]);
      fixture.touch("touchend", 2, 90, 190, [first]);
      fixture.touch("touchend", 1, 50, 190);
      expect(mouseDowns(fixture)).toHaveLength(0);
      expect(fixture.mouseEvents.at(-1)).toEqual({ type: "mousemove", clientX: 100, clientY: 150 });
    });
  });

  it("does not right-click after slow scrolling or a canceled finger", () => {
    for (const cancel of [false, true]) {
      withTrackpad((fixture) => {
        const first = { identifier: 1, clientX: 50, clientY: 250 };
        fixture.touch("touchstart", 1, 50, 250);
        fixture.touch("touchstart", 2, 90, 250, [first]);
        if (!cancel) {
          for (let delta = 1; delta <= 10; delta++) {
            fixture.touch("touchmove", 2, 90, 250 - delta, [{ ...first, clientY: 250 - delta }]);
          }
        }
        fixture.touch(cancel ? "touchcancel" : "touchend", 2, 90, 245, [first]);
        fixture.touch("touchend", 1, 50, 245);
        expect(mouseDowns(fixture)).toHaveLength(0);
      });
    }
  });

  it("does not click after slow aiming, a third finger, or remaining-finger movement", () => {
    withTrackpad((fixture) => {
      fixture.touch("touchstart", 1, 50, 250);
      for (let x = 51; x <= 60; x++) fixture.touch("touchmove", 1, x, 250);
      fixture.touch("touchend", 1, 60, 250);
      expect(mouseDowns(fixture)).toHaveLength(0);
    });
    for (const thirdFinger of [false, true]) {
      withTrackpad((fixture) => {
        const first = { identifier: 1, clientX: 50, clientY: 250 };
        const second = { identifier: 2, clientX: 90, clientY: 250 };
        fixture.touch("touchstart", 1, 50, 250);
        fixture.touch("touchstart", 2, 90, 250, [first]);
        if (thirdFinger) {
          fixture.touch("touchstart", 3, 100, 250, [first, second]);
          fixture.touch("touchend", 3, 100, 250, [first, second]);
        }
        fixture.touch("touchend", 2, 90, 250, [first]);
        if (!thirdFinger) fixture.touch("touchmove", 1, 60, 250);
        fixture.touch("touchend", 1, 60, 250);
        expect(mouseDowns(fixture)).toHaveLength(0);
      });
    }
  });

  it("allows small fingertip movement during taps", () => {
    withTrackpad((fixture) => {
      fixture.touch("touchstart", 1, 50, 250);
      fixture.touch("touchmove", 1, 51, 251);
      fixture.touch("touchend", 1, 51, 251);
      expect(mouseDowns(fixture)).toHaveLength(1);
    });
    withTrackpad((fixture) => {
      const first = { identifier: 1, clientX: 50, clientY: 250 };
      fixture.touch("touchstart", 1, 50, 250);
      fixture.touch("touchstart", 2, 90, 250, [first]);
      fixture.touch("touchmove", 2, 90, 251, [{ ...first, clientY: 251 }]);
      fixture.touch("touchend", 2, 90, 251, [first]);
      fixture.touch("touchend", 1, 50, 251);
      expect(mouseDowns(fixture)).toHaveLength(1);
      expect(fixture.wheelDeltas).toHaveLength(0);
    });
  });

  it("does not right-click for pinches or a second finger added during a drag", () => {
    for (const pinch of [false, true]) {
      withTrackpad((fixture) => {
        fixture.touch("touchstart", 1, 50, 250);
        if (!pinch) fixture.touch("touchmove", 1, 60, 250);
        const first = { identifier: 1, clientX: pinch ? 50 : 60, clientY: 250 };
        fixture.touch("touchstart", 2, 90, 250, [first]);
        if (pinch) fixture.touch("touchmove", 2, 110, 250, [{ ...first, clientX: 30 }]);
        fixture.touch("touchend", 2, 110, 250, [first]);
        fixture.touch("touchend", 1, first.clientX, 250);
        expect(mouseDowns(fixture)).toHaveLength(0);
      });
    }
  });

  it("ignores fingers held on separate controls", () => {
    withTrackpad((fixture) => {
      const control = { identifier: 2, clientX: 300, clientY: 400 };
      const screen = { identifier: 1, clientX: 50, clientY: 250 };
      fixture.touch("touchstart", 1, 50, 250, [control], [], [screen]);
      fixture.touch("touchmove", 1, 70, 250, [control], [], [{ ...screen, clientX: 70 }]);
      fixture.touch("touchend", 1, 70, 250, [control], [], []);
      expect(fixture.mouseEvents.at(-1)).toMatchObject({ type: "mousemove", clientX: 120 });
      expect(fixture.wheelDeltas).toHaveLength(0);
      expect(mouseDowns(fixture)).toHaveLength(0);
    });
  });

  it("right-clicks for a fresh batched tap after a lost drag end", () => {
    withTrackpad((fixture) => {
      fixture.touch("touchstart", 1, 50, 250);
      fixture.touch("touchmove", 1, 70, 250);
      const second = { identifier: 3, clientX: 90, clientY: 250 };
      fixture.touch("touchstart", 2, 50, 250, [], [second]);
      fixture.touch("touchend", 2, 50, 250, [second]);
      fixture.touch("touchend", 3, 90, 250);
      expect(mouseDowns(fixture)).toHaveLength(1);
      expect(mouseDowns(fixture)[0]?.button).toBe(2);
    });
  });

  it("right-clicks on a two-finger tap", () => {
    withTrackpad((fixture) => {
      const first = { identifier: 1, clientX: 50, clientY: 250 };
      fixture.touch("touchstart", 1, 50, 250);
      fixture.touch("touchstart", 2, 90, 250, [first]);
      fixture.touch("touchend", 2, 90, 250, [first]);
      expect(mouseDowns(fixture)).toHaveLength(0);
      fixture.touch("touchend", 1, 50, 250);
      expect(mouseDowns(fixture)).toEqual([
        { type: "mousedown", clientX: 100, clientY: 150, button: 2 },
      ]);
    });
  });

  it("starts a fresh gesture when a previous touch never reported its end", () => {
    withTrackpad((fixture) => {
      fixture.touch("touchstart", 1, 50, 250);
      fixture.touch("touchmove", 1, 60, 250);
      // No touchend for touch 1. The next touch must still drive the trackpad.
      fixture.touch("touchstart", 2, 150, 280);
      fixture.touch("touchmove", 2, 140, 280);
      expect(fixture.mouseEvents.at(-1)).toEqual({ type: "mousemove", clientX: 100, clientY: 150 });
    });
  });

  it("scrolls at the pointer with the view buttons", () => {
    withTrackpad((fixture) => {
      expect(fixture.viewControls.hidden).toBe(false);
      fixture.view("scroll-down");
      fixture.view("scroll-up");
      expect(fixture.wheelDeltas).toEqual([150, -150]);
    });
  });

  it("preserves the desktop point after edge-follow and ignores zero-size resizes", () => {
    let resize = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      withTrackpad((fixture) => {
        fixture.view("zoom-in");
        fixture.touch("touchstart", 1, 20, 150);
        fixture.touch("touchmove", 1, 170, 150);
        const before = fixture.pointer.style.transform;
        resize();
        expect(fixture.pointer.style.transform).toBe(before);
        const box = fixture.canvas.getBoundingClientRect;
        fixture.canvas.getBoundingClientRect = () => ({
          left: 0,
          top: 0,
          width: 0,
          height: 0,
          right: 0,
          bottom: 0,
        });
        resize();
        fixture.canvas.getBoundingClientRect = box;
        resize();
        expect(fixture.pointer.style.transform).toBe(before);
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("zooms around the pointer and keeps clicks on the same desktop point", () => {
    withTrackpad((fixture) => {
      fixture.view("zoom-in");
      expect(fixture.style.transform).toBe("translate(-50px, -75px) scale(1.5)");
      // The pointer stays put; noVNC gets the point it would see without the zoom.
      expect(fixture.pointer.style.transform).toBe("translate(100px, 150px)");
      expect(fixture.mouseEvents.at(-1)).toEqual({ type: "mousemove", clientX: 50, clientY: 125 });
      fixture.view("zoom-out");
      expect(fixture.style.transform).toBe("");
    });
  });

  it("pans a zoomed view to follow the pointer and never past the desktop", () => {
    withTrackpad((fixture) => {
      fixture.view("zoom-in");
      fixture.touch("touchstart", 1, 20, 150);
      fixture.touch("touchmove", 1, 170, 150);
      expect(fixture.style.transform).toBe("translate(-100px, -75px) scale(1.5)");
      expect(fixture.pointer.style.transform).toBe("translate(199px, 150px)");
      fixture.toggle();
      expect(fixture.style.transform).toBe("");
      expect(fixture.viewControls.hidden).toBe(true);
    });
  });
});
