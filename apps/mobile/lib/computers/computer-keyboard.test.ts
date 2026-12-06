import { describe, expect, it } from "vitest";
import {
  COMPUTER_KEYBOARD_READY_MESSAGE,
  commandsForKeyboardChange,
  computerKeyboardChanges,
  computerKeyboardReadiness,
  computerKeyboardReadyProbe,
  computerKeyboardScript,
  computerPastePlan,
  createComputerKeyboardBridge,
  isMultiLineInsert,
  NATIVE_COMPUTER_KEYBOARD_BOOT,
} from "./computer-keyboard";

describe("computer keyboard edits", () => {
  it("translates typed and deleted text at the end", () => {
    expect(computerKeyboardChanges("", "4")).toEqual({ backspaces: 0, text: "4" });
    expect(computerKeyboardChanges("4", "48")).toEqual({ backspaces: 0, text: "8" });
    expect(computerKeyboardChanges("48", "4")).toEqual({ backspaces: 1, text: "" });
    expect(computerKeyboardChanges("abc", "")).toEqual({ backspaces: 3, text: "" });
  });

  it("finds nothing new in a repeated change", () => {
    expect(computerKeyboardChanges("44", "44")).toEqual({ backspaces: 0, text: "" });
    expect(commandsForKeyboardChange({ backspaces: 0, text: "" }, true)).toEqual([]);
  });

  it("counts characters outside the basic plane once", () => {
    expect(computerKeyboardChanges("a", "a😀")).toEqual({ backspaces: 0, text: "😀" });
    expect(computerKeyboardChanges("a😀", "a")).toEqual({ backspaces: 1, text: "" });
    expect(computerKeyboardChanges("שלו", "שלום")).toEqual({ backspaces: 0, text: "ם" });
  });

  it.each([
    ["ㅎ", "하", 1, "하"],
    ["k", "か", 1, "か"],
    ["読む にほん", "読む 日本", 3, "日本"],
    ["你好 pin", "你好 拼", 3, "拼"],
    ["a😀", "a😁", 1, "😁"],
    ["482", "42", 2, "2"],
  ])("rewrites the suffix of %s to produce %s", (before, after, backspaces, text) => {
    expect(computerKeyboardChanges(before, after)).toEqual({ backspaces, text });
  });

  it("keeps a return between the characters on either side", () => {
    expect(commandsForKeyboardChange(computerKeyboardChanges("", "a\nb"), false)).toEqual([
      { type: "text", text: "a" },
      { type: "key", name: "Return" },
      { type: "text", text: "b" },
    ]);
    expect(commandsForKeyboardChange(computerKeyboardChanges("", "a\r\nb"), false)).toEqual([
      { type: "text", text: "a" },
      { type: "key", name: "Return" },
      { type: "text", text: "b" },
    ]);
  });

  it("sends Ctrl as a chord on only one newly typed key", () => {
    expect(commandsForKeyboardChange({ backspaces: 0, text: "c" }, true)).toEqual([
      { type: "char", text: "c", control: true },
    ]);
    expect(commandsForKeyboardChange({ backspaces: 0, text: "\n" }, true)).toEqual([
      { type: "key", name: "Return", control: true },
    ]);
    expect(commandsForKeyboardChange({ backspaces: 0, text: "\r\n" }, true)).toEqual([
      { type: "key", name: "Return", control: true },
    ]);
  });

  it("M01: multi-character input does not use a held Ctrl", () => {
    expect(commandsForKeyboardChange({ backspaces: 0, text: "cd" }, true)).toEqual([
      { type: "text", text: "cd" },
    ]);
    expect(commandsForKeyboardChange({ backspaces: 0, text: "\nb" }, true)).toEqual([
      { type: "key", name: "Return" },
      { type: "text", text: "b" },
    ]);
  });

  it("M01: an autocorrect replacement does not use a held Ctrl", () => {
    expect(commandsForKeyboardChange({ backspaces: 2, text: "he" }, true)).toEqual([
      { type: "backspace", count: 2 },
      { type: "text", text: "he", replacement: true },
    ]);
    expect(commandsForKeyboardChange({ backspaces: 1, text: "" }, true)).toEqual([
      { type: "backspace", count: 1 },
    ]);
    expect(commandsForKeyboardChange({ backspaces: 2, text: "" }, false)).toEqual([
      { type: "backspace", count: 2 },
    ]);
  });

  it("carries the keyboard's open state to the screen page", () => {
    const script = computerKeyboardScript({ type: "keyboard", open: true });
    expect(script).toBe(
      'window.rakazoComputerKeyboard?.run({"type":"keyboard","open":true});true;',
    );
  });

  it("embeds commands as JSON that cannot break out of the injected call", () => {
    const script = computerKeyboardScript({
      type: "text",
      text: '</script>\u2028");alert(1)',
    });
    expect(script.startsWith("window.rakazoComputerKeyboard?.run(")).toBe(true);
    expect(script.endsWith(");true;")).toBe(true);
    const json = script.slice("window.rakazoComputerKeyboard?.run(".length, -");true;".length);
    expect(json).not.toContain("<");
    expect(JSON.parse(json)).toEqual({ type: "text", text: '</script>\u2028");alert(1)' });
  });

  it("queues commands until the screen keyboard bridge is ready", () => {
    const bridge = createComputerKeyboardBridge();
    const text = { type: "text" as const, text: "a" };
    const enter = { type: "key" as const, name: "Return" as const };
    expect(bridge.push(text)).toEqual([]);
    expect(bridge.push(enter)).toEqual([]);
    expect(bridge.ready()).toEqual([text, enter]);
    expect(bridge.isReady()).toBe(true);
    expect(bridge.push(text)).toEqual([text]);
    expect(bridge.ready()).toEqual([]);
    const nextBridge = createComputerKeyboardBridge();
    expect(nextBridge.isReady()).toBe(false);
    expect(nextBridge.push(enter)).toEqual([]);
    expect(nextBridge.ready()).toEqual([enter]);
  });

  it("asks the screen page to report when the keyboard bridge exists", () => {
    const script = computerKeyboardReadyProbe('1"</script>');
    expect(script.endsWith(";true;")).toBe(true);
    expect(script).toContain("window.rakazoComputerKeyboard");
    expect(script).toContain("ReactNativeWebView.postMessage");
    expect(script).not.toContain("<");
    const posted: string[] = [];
    for (const capabilities of [undefined, { paste: true }]) {
      new Function("window", script)({
        rakazoComputerKeyboard: { run: () => {}, capabilities },
        ReactNativeWebView: { postMessage: (message: string) => posted.push(message) },
      });
    }
    expect(posted).toEqual([
      `${COMPUTER_KEYBOARD_READY_MESSAGE}:1"</script>`,
      `${COMPUTER_KEYBOARD_READY_MESSAGE}:1"</script>:paste`,
    ]);
  });

  it("reads paste support from the ready message", () => {
    const ready = `${COMPUTER_KEYBOARD_READY_MESSAGE}:4`;
    expect(computerKeyboardReadiness(ready, "4")).toEqual({ paste: false });
    expect(computerKeyboardReadiness(`${ready}:paste`, "4")).toEqual({ paste: true });
    expect(computerKeyboardReadiness(ready, "5")).toBeNull();
    expect(computerKeyboardReadiness(`${ready}:paste`, "5")).toBeNull();
    expect(computerKeyboardReadiness("something else", "4")).toBeNull();
  });

  it("the ready probe reports what the page's bridge can do", () => {
    const run = (bridge: object) => {
      const posted: string[] = [];
      new Function("window", computerKeyboardReadyProbe("4"))({
        rakazoComputerKeyboard: bridge,
        ReactNativeWebView: { postMessage: (message: string) => posted.push(message) },
      });
      return computerKeyboardReadiness(posted[0] ?? "", "4");
    };
    expect(run({ run: () => {}, capabilities: { paste: true } })).toEqual({ paste: true });
    expect(run({ run: () => {} })).toEqual({ paste: false });
  });

  it("announces native Paste, so an older page hides its own", () => {
    expect(NATIVE_COMPUTER_KEYBOARD_BOOT).toContain("window.__rakazoNativeKeys=true");
    expect(NATIVE_COMPUTER_KEYBOARD_BOOT).toContain("window.__rakazoNativePaste=true");
  });

  it("sends a paste as one command that keeps its newlines", () => {
    const script = computerKeyboardScript({ type: "paste", text: "one\ntwo" });
    expect(script).toBe(
      'window.rakazoComputerKeyboard?.run({"type":"paste","text":"one\\ntwo"});true;',
    );
  });
});

describe("computer paste plan", () => {
  it.each(["hello", "one\ntwo\r\nthree\n", "\n", "café", "שלום", "中文", "😀", "one\nשלום"])(
    "pastes %j through the remote clipboard as it is",
    (text) => {
      expect(computerPastePlan(text, true)).toEqual({ kind: "paste", text });
    },
  );

  it.each(["\n", "\r\n", "\r"])("C01: refuses %j on an image without paste support", (text) => {
    expect(computerPastePlan(text, false)).toEqual({ kind: "refuse" });
  });

  it("types single-line text on an image without paste support", () => {
    expect(computerPastePlan("hello", false)).toEqual({ kind: "type", text: "hello" });
  });

  it("refuses multi-line text on an image without paste support", () => {
    expect(computerPastePlan("one\ntwo", false)).toEqual({ kind: "refuse" });
  });

  it("C02: tells a multi-line insert from a lone Return", () => {
    expect(isMultiLineInsert("one\ntwo")).toBe(true);
    expect(isMultiLineInsert("one\n")).toBe(true);
    expect(isMultiLineInsert("\n")).toBe(false);
    expect(isMultiLineInsert("\r\n")).toBe(false);
    expect(isMultiLineInsert("\n\n")).toBe(true);
    expect(isMultiLineInsert("word")).toBe(false);
  });
});
