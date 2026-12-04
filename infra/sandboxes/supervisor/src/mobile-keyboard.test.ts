import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPasteFlow,
  REMOTE_CLIPBOARD_DESKTOP,
  REMOTE_PASTE_NOW_MARK,
} from "../../computer/clipboard-bridge.js";
import {
  attachMobileKeyboard,
  attachRemoteKeyBar,
  isTouchBrowser,
  mobileInputChanges,
} from "../../computer/mobile-keyboard.js";
import { createRemoteKeys } from "../../computer/remote-keys.js";
import { COMPUTER_IMAGE_CONTEXT_FILES } from "./computer-image-files.js";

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
  overrides: {
    pasteText?: (text: string, options?: { before?: () => void }) => boolean;
    /** Paste through the real paste flow, which records the clipboard in `clipboard`. */
    realPaste?: boolean;
    /** The desktop name the computer reports; the default is one that pastes marked text. */
    desktopName?: string;
    nativeKeys?: boolean;
    keyBar?: boolean;
    chromeRoot?: { contains(target: unknown): boolean };
  } = {},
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
  const clipboard: string[] = [];
  const rfbListeners = new Map<string, (event: object) => void>();
  const rfb = {
    viewOnly: false,
    focusOnClick: true,
    sendKey: (keysym: number, code?: string, down?: boolean) => keys.push([keysym, code, down]),
    clipboardPasteFrom: (text: string) => clipboard.push(text),
    addEventListener: (type: string, listener: (event: object) => void) =>
      rfbListeners.set(type, listener),
    removeEventListener: (type: string) => rfbListeners.delete(type),
  };
  const remoteKeys = createRemoteKeys(rfb);
  let keyboard: Keyboard | undefined;
  class Keyboard {
    onkeyevent: ((keysym: number, code: string, down: boolean) => void) | null = null;
    constructor() {
      keyboard = this;
    }
    grab() {}
    ungrab() {}
  }
  const pasteText = overrides.realPaste ? createPasteFlow(rfb) : overrides.pasteText;
  rfbListeners.get("desktopname")?.({
    detail: { name: overrides.desktopName ?? REMOTE_CLIPBOARD_DESKTOP },
  });
  const windowTarget: {
    __rakazoNativeKeys: boolean;
    rakazoComputerKeyboard?: {
      capabilities?: { paste?: boolean };
      run: (command: {
        type: string;
        name?: string;
        text?: string;
        control?: boolean;
        count?: number;
      }) => void;
    };
  } = { __rakazoNativeKeys: overrides.nativeKeys === true };
  const detach = attachMobileKeyboard(rfb, {
    button,
    input,
    keyBar,
    keys: remoteKeys,
    Keyboard,
    backspaceKeysym: 0xff08,
    lookupKeysym: (codePoint: number) => codePoint,
    documentTarget,
    windowTarget,
    pasteText,
    chromeRoot: overrides.chromeRoot,
  });
  return {
    input,
    inputListeners,
    keys,
    clipboard,
    remoteKeys,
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

afterEach(() => {
  vi.useRealTimers();
});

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

  it("ships and initializes the keyboard bridge in the computer image", () => {
    const root = path.resolve(import.meta.dirname, "../../computer");
    const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
    const embed = readFileSync(path.join(root, "embed.html"), "utf8");
    const start = readFileSync(path.join(root, "start.sh"), "utf8");
    expect(dockerfile).toMatch(/mobile-keyboard\.js/);
    expect(embed).toMatch(/attachMobileKeyboard/);
    expect(embed).toMatch(/mobile-keyboard-input/);
    expect(embed).toMatch(/aria-label="Remote computer keyboard input"\s+aria-hidden="true"/);
    expect(embed).toMatch(/mobile-trackpad/);
    expect(embed).toMatch(/mobile-key-bar/);
    expect(embed).toMatch(/data-key="Escape"/);
    expect(embed).toMatch(/__rakazoNativeKeys/);
    expect(embed).toMatch(/--mobile-visual-height/);
    const keyboard = readFileSync(path.join(root, "mobile-keyboard.js"), "utf8");
    expect(keyboard).toMatch(/rakazoComputerKeyboard/);
    expect(keyboard).toMatch(/__rakazoNativeKeys/);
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
    expect(pasteText).toHaveBeenCalledWith("from-phone", expect.anything());
    expect(keys).toEqual([]);
    expect(input.value).toBe(seed);
  });

  it("runs a paste command through the remote clipboard, with newlines intact", () => {
    const pasteText = vi.fn(() => true);
    const { keys, windowTarget } = keyboardFixture({ pasteText });
    expect(windowTarget.rakazoComputerKeyboard?.capabilities?.paste).toBe(true);
    windowTarget.rakazoComputerKeyboard?.run({ type: "paste", text: "one\ntwo" });
    expect(pasteText).toHaveBeenCalledWith("one\ntwo");
    expect(keys).toEqual([]);
  });

  it("does not advertise paste without a way to run it", () => {
    const { keys, windowTarget } = keyboardFixture();
    expect(windowTarget.rakazoComputerKeyboard?.capabilities?.paste).toBe(false);
    windowTarget.rakazoComputerKeyboard?.run({ type: "paste", text: "one\ntwo" });
    expect(keys).toEqual([]);
  });

  it.each([
    ["a keyboard strip", "insertFromPaste", "one\ntwo"],
    ["a suggestion", "insertReplacementText", "one\ntwo"],
    ["dictation", "insertText", "one\ntwo\n"],
  ])("C02: multi-line text from %s goes through the paste flow", (_source, inputType, text) => {
    const pasteText = vi.fn(() => true);
    const { input, inputListeners, keys } = keyboardFixture({ pasteText });
    const seed = input.value;
    input.value = `${seed}${text}`;
    inputListeners.get("input")?.({ target: input, inputType });
    expect(pasteText).toHaveBeenCalledWith(text, expect.anything());
    expect(keys).toEqual([]);
    expect(input.value).toBe(seed);
  });

  const replaceWith = (
    pasteText: (text: string, options?: { before?: () => void }) => boolean,
    replacement: string,
  ) => {
    const fixture = keyboardFixture({ pasteText });
    const { input, inputListeners, keys } = fixture;
    const seed = input.value;
    input.value = `${seed}teh`;
    inputListeners.get("input")?.({ target: input, inputType: "insertText" });
    keys.length = 0;
    input.value = `${seed}${replacement}`;
    inputListeners.get("input")?.({ target: input, inputType: "insertReplacementText" });
    return { ...fixture, seed };
  };
  const twoBackspaces = [
    [0xff08, "Backspace", undefined],
    [0xff08, "Backspace", undefined],
  ];

  it("C02: holds what a suggestion replaced until its text is really pasted", () => {
    let release: (() => void) | undefined;
    const { keys } = replaceWith((_text, options) => {
      release = options?.before;
      return true;
    }, "the\nend");
    expect(keys).toEqual([]);
    release?.();
    expect(keys).toEqual(twoBackspaces);
  });

  it("C02: a refused replacement sends no Backspaces", () => {
    const pasteText = vi.fn(() => true);
    const { input, keys, seed } = replaceWith(pasteText, "the\nend");
    expect(pasteText).toHaveBeenCalledOnce();
    expect(keys).toEqual([]);
    expect(input.value).toBe(seed);
  });

  it("C02: a closed connection falls back to typing, Backspaces included", () => {
    const { keys } = replaceWith(() => false, "the end");
    expect(keys.slice(0, 2)).toEqual(twoBackspaces);
  });

  const pasted = (text: string) => `${REMOTE_PASTE_NOW_MARK}${text}`;

  it.each([
    ["the field's own Paste", "insertFromPaste"],
    ["a clipboard strip or dictation", "insertText"],
  ])("multi-line text from %s reaches the computer whole, at once", (_source, inputType) => {
    vi.useFakeTimers();
    const { input, inputListeners, keys, clipboard } = keyboardFixture({ realPaste: true });
    const seed = input.value;
    const text = "echo one\necho two\r\necho three\n";
    input.value = `${seed}${text}`;
    inputListeners.get("input")?.({ target: input, inputType });
    // The computer pastes it once it holds it, so no key is sent from here, now or later.
    expect(clipboard).toEqual([pasted(text)]);
    vi.runAllTimers();
    expect(keys).toEqual([]);
    expect(input.value).toBe(seed);
  });

  it("a suggestion's lines go in right after Backspaces for what it rewrote", () => {
    vi.useFakeTimers();
    const { input, inputListeners, keys, clipboard } = keyboardFixture({ realPaste: true });
    const seed = input.value;
    input.value = `${seed}teh`;
    inputListeners.get("input")?.({ target: input, inputType: "insertText" });
    keys.length = 0;
    input.value = `${seed}the\nend`;
    inputListeners.get("input")?.({ target: input, inputType: "insertReplacementText" });
    // The "t" both share stays.
    expect(clipboard).toEqual([pasted("he\nend")]);
    vi.runAllTimers();
    expect(keys).toEqual(twoBackspaces);
  });

  it.each([
    ["short", "one\ntwo"],
    // Longer than the field keeps outside a composition.
    ["long", "echo one two three\n".repeat(8)],
  ])(
    "%s lines pasted during a composition are not typed again by its next update",
    (_size, text) => {
      vi.useFakeTimers();
      const { input, inputListeners, keys, clipboard } = keyboardFixture({ realPaste: true });
      const seed = input.value;
      inputListeners.get("compositionstart")?.({});
      input.value = `${seed}${text}`;
      inputListeners.get("input")?.({ target: input, inputType: "insertText", isComposing: true });
      expect(clipboard).toEqual([pasted(text)]);
      // The input method reports the same text once more as it commits it.
      inputListeners.get("input")?.({ target: input, inputType: "insertText", isComposing: true });
      inputListeners.get("compositionend")?.({});
      vi.runAllTimers();
      expect(clipboard).toEqual([pasted(text)]);
      expect(keys).toEqual([]);
      input.value += "x";
      inputListeners.get("input")?.({ target: input, inputType: "insertText" });
      expect(keys).toEqual([[120, undefined, undefined]]);
    },
  );

  it("types the lines on a computer that cannot paste them itself", () => {
    const { input, inputListeners, keys, clipboard, windowTarget } = keyboardFixture({
      realPaste: true,
      desktopName: "x11vnc",
    });
    const seed = input.value;
    input.value = `${seed}a\nb`;
    inputListeners.get("input")?.({ target: input, inputType: "insertFromPaste" });
    windowTarget.rakazoComputerKeyboard?.run({ type: "paste", text: "c\nd" });
    expect(clipboard).toEqual([]);
    expect(keys).toEqual([
      [97, undefined, undefined],
      [0xff0d, "Enter", undefined],
      [98, undefined, undefined],
      [99, undefined, undefined],
      [0xff0d, "Enter", undefined],
      [100, undefined, undefined],
    ]);
  });

  it("C02: a lone Enter still presses Return", () => {
    const pasteText = vi.fn(() => true);
    const { input, inputListeners, keys } = keyboardFixture({ pasteText });
    input.value = `${input.value}\n`;
    inputListeners.get("input")?.({ target: input, inputType: "insertLineBreak" });
    expect(pasteText).not.toHaveBeenCalled();
    expect(keys).toEqual([[0xff0d, "Enter", undefined]]);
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
    windowTarget.rakazoComputerKeyboard?.run({ type: "key", name: "Escape" });
    windowTarget.rakazoComputerKeyboard?.run({ type: "key", name: "Tab" });
    windowTarget.rakazoComputerKeyboard?.run({ type: "key", name: "ArrowUp" });
    windowTarget.rakazoComputerKeyboard?.run({ type: "char", text: "c", control: true });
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
    expect(windowTarget.rakazoComputerKeyboard).toBeUndefined();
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
    windowTarget.rakazoComputerKeyboard?.run({ type: "key", name: "ArrowLeft" });
    expect(keys).toEqual([[0xff51, "ArrowLeft", undefined]]);
  });

  it("holds Ctrl from the key bar for every key until it is tapped again", () => {
    const { keys, keyBarListeners, buttons, input, inputListeners, remoteKeys } = keyboardFixture({
      keyBar: true,
    });
    const control = buttons.find((item) => item.getAttribute("data-key") === "Control");
    keyBarListeners.get("click")?.({
      target: control,
      preventDefault() {},
    });
    expect(remoteKeys.modifierHeld("Control")).toBe(true);
    const seed = input.value;
    input.value = `${seed}c`;
    inputListeners.get("input")?.({ target: input, inputType: "insertText" });
    expect(keys).toEqual([
      [0xffe3, "ControlLeft", true],
      [99, undefined, true],
      [99, undefined, false],
      [0xffe3, "ControlLeft", false],
    ]);
    expect(remoteKeys.modifierHeld("Control")).toBe(true);
    const escapeKey = buttons.find((item) => item.getAttribute("data-key") === "Escape");
    keyBarListeners.get("click")?.({ target: escapeKey, preventDefault() {} });
    expect(keys.slice(4)).toEqual([
      [0xffe3, "ControlLeft", true],
      [0xff1b, "Escape", true],
      [0xff1b, "Escape", false],
      [0xffe3, "ControlLeft", false],
    ]);
    keyBarListeners.get("click")?.({ target: control, preventDefault() {} });
    expect(remoteKeys.modifierHeld("Control")).toBe(false);
    keyBarListeners.get("click")?.({ target: escapeKey, preventDefault() {} });
    expect(keys.slice(8)).toEqual([[0xff1b, "Escape", undefined]]);
  });

  it("holds a held Ctrl down around a key that noVNC sends on keydown", () => {
    const { keys, keyBarListeners, buttons, input, inputListeners, keyboard, remoteKeys } =
      keyboardFixture({ keyBar: true });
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
    expect(remoteKeys.modifierHeld("Control")).toBe(true);
    keyBarListeners.get("click")?.({ target: control, preventDefault() {} });
    const seed = input.value;
    input.value = `${seed}a`;
    inputListeners.get("input")?.({ target: input, inputType: "insertText" });
    expect(keys.slice(4)).toEqual([[97, undefined, undefined]]);
  });

  it("leaves a held Ctrl out of a modifier keydown", () => {
    const { keys, keyBarListeners, buttons, keyboard, remoteKeys } = keyboardFixture({
      keyBar: true,
    });
    const control = buttons.find((item) => item.getAttribute("data-key") === "Control");
    keyBarListeners.get("click")?.({ target: control, preventDefault() {} });
    keyboard?.onkeyevent?.(0xffe1, "ShiftLeft", true);
    keyboard?.onkeyevent?.(0xffe1, "ShiftLeft", false);
    expect(remoteKeys.modifierHeld("Control")).toBe(true);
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

  it("applies a held Ctrl to a Backspace found by a deleting input", () => {
    const { keys, keyBarListeners, buttons, input, inputListeners, remoteKeys } = keyboardFixture({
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
    expect(remoteKeys.modifierHeld("Control")).toBe(true);
  });

  it("leaves the key bar's visibility to the dock", () => {
    const { keyBar } = keyboardFixture({ keyBar: true });
    expect(keyBar?.hidden).toBe(true);
  });

  it("lets every dock control receive taps while the keyboard is open", () => {
    const handle = {};
    const { rootListeners, documentTarget, input } = keyboardFixture({
      chromeRoot: { contains: (target) => target === handle },
    });
    documentTarget.activeElement = input;
    const handleTap = preventableEvent(handle);
    rootListeners.get("touchstart")?.(handleTap);
    expect(handleTap.defaultPrevented).toBe(false);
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

describe("attachRemoteKeyBar", () => {
  function keyBarFixture() {
    const listeners = new Map<string, (event: object) => void>();
    const documentListeners = new Map<string, (event: object) => void>();
    const keyBar = {
      scrollHeight: 0,
      clientHeight: 0,
      addEventListener: (type: string, listener: (event: object) => void) =>
        listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    const documentTarget = {
      addEventListener: (type: string, listener: (event: object) => void) =>
        documentListeners.set(type, listener),
      removeEventListener: (type: string) => documentListeners.delete(type),
    };
    const sent: Array<[number, string?, boolean?]> = [];
    const keys = createRemoteKeys({
      sendKey: (keysym: number, code?: string, down?: boolean) => sent.push([keysym, code, down]),
    });
    const detach = attachRemoteKeyBar(keyBar, { keys, documentTarget });
    const click = (name: string) => {
      const event = preventableEvent(keyButton(name));
      listeners.get("click")?.(event);
      return event;
    };
    return { click, detach, documentListeners, keys, listeners, sent };
  }

  it("sends the panel's keys without a phone keyboard, as with a mouse", () => {
    const { click, keys, sent } = keyBarFixture();
    expect(click("Escape").defaultPrevented).toBe(true);
    expect(sent).toEqual([[0xff1b, "Escape", undefined]]);
    sent.length = 0;
    // A modifier from the panel holds for the panel's next key.
    click("Control");
    expect(keys.modifierHeld("Control")).toBe(true);
    click("Tab");
    expect(sent).toEqual([
      [0xffe3, "ControlLeft", true],
      [0xff09, "Tab", true],
      [0xff09, "Tab", false],
      [0xffe3, "ControlLeft", false],
    ]);
  });

  it("keeps the focus where it is on a press, and removes itself", () => {
    const { detach, documentListeners, listeners } = keyBarFixture();
    const down = { ...preventableEvent(keyButton("Home")), type: "mousedown" };
    listeners.get("mousedown")?.(down);
    expect(down.defaultPrevented).toBe(true);
    detach();
    expect(listeners.size).toBe(0);
    expect(documentListeners.size).toBe(0);
  });

  it("does nothing without a panel or keys", () => {
    const keys = createRemoteKeys({ sendKey: () => {} });
    expect(() => attachRemoteKeyBar(null, { keys })()).not.toThrow();
  });
});
