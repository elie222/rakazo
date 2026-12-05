// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, createElement, createRef, forwardRef, useImperativeHandle } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeActionButtonProps } from "../../lib/native/native-controls";
import type { ComputerKeyboardBarHandle } from "./computer-keyboard-bar";
import { ComputerKeyboardBar } from "./computer-keyboard-bar";

type InputProps = {
  value?: string;
  multiline?: boolean;
  autoCorrect?: boolean;
  autoCapitalize?: string;
  submitBehavior?: string;
  onFocus: () => void;
  onBlur: () => void;
  onChangeText: (text: string) => void;
  onKeyPress?: (event: { nativeEvent: { key: string } }) => void;
  onSelectionChange?: (event: {
    nativeEvent: { selection: { start: number; end: number } };
  }) => void;
  onSubmitEditing: () => void;
};
const input = vi.hoisted(() => ({
  props: {} as InputProps,
  focus: (() => {}) as () => void,
  blur: (() => {}) as () => void,
  setNativeProps: (() => {}) as () => void,
  setSelection: (() => {}) as (start: number, end: number) => void,
  appState: undefined as ((state: string) => void) | undefined,
  keyboardVisible: false,
  clipboardText: "" as string | Error,
  alerts: [] as Array<{
    title: string;
    message?: string;
    buttons?: Array<{ text: string; style?: string; onPress?: () => void }>;
  }>,
}));
vi.mock("expo-clipboard", () => ({
  getStringAsync: async () => {
    if (input.clipboardText instanceof Error) throw input.clipboardText;
    return input.clipboardText;
  },
}));
vi.mock("react-native", () => ({
  Alert: {
    alert: (
      title: string,
      message?: string,
      buttons?: Array<{ text: string; style?: string; onPress?: () => void }>,
    ) => {
      input.alerts.push({ title, message, buttons });
    },
  },
  AppState: {
    addEventListener: (_type: string, listener: (state: string) => void) => {
      input.appState = listener;
      return { remove: () => undefined };
    },
  },
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ children, style }: { children: ReactNode; style?: unknown }) => (
    <div data-style={JSON.stringify(style)}>{children}</div>
  ),
  TextInput: forwardRef((props: InputProps, ref) => {
    input.props = props;
    useImperativeHandle(ref, () => ({
      focus: input.focus,
      blur: input.blur,
      setNativeProps: input.setNativeProps,
      setSelection: input.setSelection,
    }));
    return null;
  }),
}));
vi.mock("react-native-keyboard-controller", () => ({
  useKeyboardState: () => input.keyboardVisible,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../lib/native/native", () => ({
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
}));
vi.mock("../native/native-action-button", () => ({
  NativeActionButton: (props: NativeActionButtonProps) => (
    <button
      type="button"
      aria-label={props.accessibilityLabel ?? props.label}
      aria-pressed={props.selected}
      disabled={props.disabled}
      data-size={props.size}
      data-icon={props.icon?.ios}
      data-style={JSON.stringify(props.style)}
      onClick={props.onPress}
    >
      {props.label}
    </button>
  ),
}));

async function renderBar(pasteSupport: boolean | null = true) {
  input.alerts = [];
  const view = document.createElement("div");
  const root = createRoot(view);
  const onCommand = vi.fn();
  // A focused field: focus() and blur() report back the way the native input does.
  input.focus = vi.fn(() => input.props.onFocus());
  input.blur = vi.fn(() => input.props.onBlur());
  input.setNativeProps = vi.fn();
  input.setSelection = vi.fn();
  let now = 1_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const handle = createRef<ComputerKeyboardBarHandle>();
  const render = (active: boolean, keyboardSession = "1") =>
    act(async () =>
      root.render(
        createElement(ComputerKeyboardBar, {
          ref: handle,
          active,
          keyboardSession,
          onCommand,
          pasteSupport,
        }),
      ),
    );
  await render(true);
  const mountCommands = [...onCommand.mock.calls];
  onCommand.mockClear();
  const button = (name: string) => view.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`);
  // Whatever the field starts with; typed values below are what it holds after each keystroke.
  const start = input.props.value ?? "";
  return {
    view,
    handle,
    onCommand,
    mountCommands,
    button,
    click: async (name: string) => act(async () => button(name)!.click()),
    type: async (...values: string[]) => {
      for (const value of values) await act(async () => input.props.onChangeText(start + value));
    },
    // iOS reports some keystrokes twice before React renders again.
    typeTwice: async (...values: string[]) => {
      for (const value of values) {
        await act(async () => {
          const onChangeText = input.props.onChangeText;
          onChangeText(start + value);
          onChangeText(start + value);
        });
      }
    },
    key: async (key: string) => act(async () => input.props.onKeyPress?.({ nativeEvent: { key } })),
    setActive: render,
    select: async (start: number, end = start) =>
      act(async () =>
        input.props.onSelectionChange?.({ nativeEvent: { selection: { start, end } } }),
      ),
    later: (ms: number) => {
      now += ms;
    },
    unmount: async () => act(async () => root.unmount()),
  };
}

describe("computer keyboard accessory", () => {
  afterEach(() => vi.restoreAllMocks());

  it("toggles focus, and holds Ctrl for keys, typing and Return until tapped again", async () => {
    const bar = await renderBar();
    try {
      expect(bar.view.querySelectorAll('[data-size="compact"]')).toHaveLength(9);
      expect(bar.button("Show keyboard")!.dataset.icon).toBe("keyboard");
      await bar.click("Show keyboard");
      expect(bar.button("Hide keyboard")!.getAttribute("aria-pressed")).toBe("true");
      await bar.click("Hide keyboard");
      expect(bar.button("Show keyboard")!.getAttribute("aria-pressed")).toBe("false");
      await bar.click("Control");
      expect(bar.button("Control")!.getAttribute("aria-pressed")).toBe("true");
      await bar.click("Escape");
      expect(bar.onCommand).toHaveBeenLastCalledWith({
        type: "key",
        name: "Escape",
        control: true,
      });
      expect(bar.button("Control")!.getAttribute("aria-pressed")).toBe("true");
      await bar.type("c");
      expect(bar.onCommand).toHaveBeenLastCalledWith({ type: "char", text: "c", control: true });
      await act(async () => input.props.onSubmitEditing());
      expect(bar.onCommand).toHaveBeenLastCalledWith({
        type: "key",
        name: "Return",
        control: true,
      });
      expect(bar.button("Control")!.getAttribute("aria-pressed")).toBe("true");
      await bar.click("Control");
      expect(bar.button("Control")!.getAttribute("aria-pressed")).toBe("false");
      await bar.click("Tab");
      expect(bar.onCommand).toHaveBeenLastCalledWith({ type: "key", name: "Tab" });
    } finally {
      await bar.unmount();
    }
  });

  it("tells the screen when the phone keyboard opens and closes", async () => {
    const bar = await renderBar();
    try {
      expect(bar.mountCommands).toEqual([[{ type: "keyboard", open: false }]]);
      input.keyboardVisible = true;
      await bar.setActive(true);
      expect(bar.onCommand.mock.calls).toEqual([[{ type: "keyboard", open: true }]]);
      input.keyboardVisible = false;
      await bar.setActive(true);
      expect(bar.onCommand).toHaveBeenLastCalledWith({ type: "keyboard", open: false });
      expect(bar.onCommand).toHaveBeenCalledTimes(2);
    } finally {
      input.keyboardVisible = false;
      await bar.unmount();
    }
  });

  it("V08: replays the keyboard state to each newly loaded screen page", async () => {
    const bar = await renderBar();
    try {
      input.keyboardVisible = true;
      await bar.setActive(true);
      bar.onCommand.mockClear();
      await bar.setActive(true, "2");
      expect(bar.onCommand.mock.calls).toEqual([[{ type: "keyboard", open: true }]]);
      await bar.setActive(true, "2");
      expect(bar.onCommand).toHaveBeenCalledOnce();
      input.keyboardVisible = false;
      await bar.setActive(true, "2");
      bar.onCommand.mockClear();
      await bar.setActive(true, "3");
      expect(bar.onCommand.mock.calls).toEqual([[{ type: "keyboard", open: false }]]);
    } finally {
      input.keyboardVisible = false;
      await bar.unmount();
    }
  });

  it("pastes a single line through the remote clipboard", async () => {
    const bar = await renderBar();
    try {
      input.clipboardText = "from phone";
      await bar.click("Paste");
      expect(bar.onCommand.mock.calls).toEqual([[{ type: "paste", text: "from phone" }]]);
      expect(input.alerts).toEqual([]);
    } finally {
      await bar.unmount();
    }
  });

  it("C05: Paste neither uses nor lets go of a held Ctrl", async () => {
    const bar = await renderBar();
    try {
      input.clipboardText = "from phone";
      await bar.click("Control");
      await bar.click("Paste");
      expect(bar.onCommand).toHaveBeenLastCalledWith({ type: "paste", text: "from phone" });
      expect(bar.button("Control")!.getAttribute("aria-pressed")).toBe("true");
    } finally {
      await bar.unmount();
    }
  });

  it("keeps an open keyboard open after Paste", async () => {
    const bar = await renderBar();
    try {
      input.clipboardText = "from phone";
      await bar.click("Show keyboard");
      await bar.click("Paste");
      expect(input.blur).not.toHaveBeenCalled();
      expect(bar.button("Hide keyboard")).not.toBeNull();
    } finally {
      await bar.unmount();
    }
  });

  it.each(["one\ntwo\nthree", "\n"])(
    "pastes clipboard text %j at once, line breaks intact",
    async (text) => {
      const bar = await renderBar();
      try {
        input.clipboardText = text;
        await bar.click("Paste");
        expect(bar.onCommand.mock.calls).toEqual([[{ type: "paste", text }]]);
        expect(input.alerts).toEqual([]);
      } finally {
        await bar.unmount();
      }
    },
  );

  it("C02: multi-line text from the keyboard strip or dictation goes in at once", async () => {
    const bar = await renderBar();
    try {
      await bar.type("one\ntwo");
      expect(bar.onCommand.mock.calls).toEqual([[{ type: "paste", text: "one\ntwo" }]]);
      expect(input.alerts).toEqual([]);
    } finally {
      await bar.unmount();
    }
  });

  it("C01: refuses a lone line break on an image without paste support", async () => {
    const bar = await renderBar(false);
    try {
      input.clipboardText = "\r\n";
      await bar.click("Paste");
      expect(bar.onCommand).not.toHaveBeenCalled();
      expect(input.alerts.map((alert) => alert.title)).toEqual(["This text can't be pasted here"]);
    } finally {
      await bar.unmount();
    }
  });

  describe("when the input method rewrites what it reported", () => {
    it("M01: keeps Ctrl held, and out of a Backspace and an autocorrect replacement", async () => {
      const bar = await renderBar();
      try {
        await bar.type("teh");
        await bar.click("Control");
        bar.onCommand.mockClear();
        await bar.type("the");
        expect(bar.onCommand.mock.calls).toEqual([
          [{ type: "backspace", count: 2 }],
          [{ type: "text", text: "he", replacement: true }],
        ]);
        expect(bar.button("Control")!.getAttribute("aria-pressed")).toBe("true");
        await bar.type("th");
        expect(bar.onCommand).toHaveBeenLastCalledWith({ type: "backspace", count: 1 });
        expect(bar.button("Control")!.getAttribute("aria-pressed")).toBe("true");
        await bar.type("thm");
        expect(bar.onCommand).toHaveBeenLastCalledWith({ type: "char", text: "m", control: true });
        expect(bar.button("Control")!.getAttribute("aria-pressed")).toBe("true");
      } finally {
        await bar.unmount();
      }
    });

    it("C02: a replacement sends its Backspaces right before its lines", async () => {
      const bar = await renderBar();
      try {
        await bar.type("teh");
        bar.onCommand.mockClear();
        await bar.type("the\nשלום");
        expect(bar.onCommand.mock.calls).toEqual([
          [{ type: "backspace", count: 2 }],
          [{ type: "paste", text: "he\nשלום" }],
        ]);
      } finally {
        await bar.unmount();
      }
    });

    it("C04: a refused replacement sends no Backspaces", async () => {
      const bar = await renderBar(false);
      try {
        await bar.type("teh");
        bar.onCommand.mockClear();
        await bar.type("the\nend");
        expect(bar.onCommand).not.toHaveBeenCalled();
        expect(input.alerts.map((alert) => alert.title)).toEqual([
          "This text can't be pasted here",
        ]);
      } finally {
        await bar.unmount();
      }
    });
  });

  it("keeps every control at least 44 by 44 on a 360 px phone", async () => {
    const bar = await renderBar();
    try {
      const styleOf = (element: Element) =>
        JSON.parse(element.getAttribute("data-style") ?? "{}") as Record<string, number>;
      const controls = [...bar.view.querySelectorAll('[data-size="compact"]')];
      expect(controls).toHaveLength(9);
      for (const control of controls) {
        const style = styleOf(control);
        expect(style.minWidth).toBeGreaterThanOrEqual(44);
        expect(style.minHeight).toBeGreaterThanOrEqual(44);
      }
      // The two groups wrap onto their own rows when they do not fit side by side.
      const barStyle = JSON.parse(
        bar.view.firstElementChild?.getAttribute("data-style") ?? "[{}]",
      )[0] as { flexWrap: string; gap: number; paddingHorizontal: number };
      expect(barStyle.flexWrap).toBe("wrap");
      const available = 360 - 2 * barStyle.paddingHorizontal;
      const rows = [...(bar.view.firstElementChild?.children ?? [])].filter((row) =>
        row.querySelector('[data-size="compact"]'),
      );
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        const count = row.querySelectorAll('[data-size="compact"]').length;
        const needed = count * 44 + (count - 1) * barStyle.gap;
        expect(styleOf(row).flexBasis).toBe(needed);
        expect(needed).toBeLessThanOrEqual(available);
      }
    } finally {
      await bar.unmount();
    }
  });

  it("types a single line on an image without paste support", async () => {
    const bar = await renderBar(false);
    try {
      input.clipboardText = "from phone";
      await bar.click("Paste");
      expect(bar.onCommand.mock.calls).toEqual([[{ type: "text", text: "from phone" }]]);
    } finally {
      await bar.unmount();
    }
  });

  it("refuses multi-line text on an image without paste support", async () => {
    const bar = await renderBar(false);
    try {
      input.clipboardText = "one\ntwo";
      await bar.click("Paste");
      expect(bar.onCommand).not.toHaveBeenCalled();
      expect(input.alerts.map((alert) => alert.title)).toEqual(["This text can't be pasted here"]);
    } finally {
      await bar.unmount();
    }
  });

  it("pastes text beyond Latin-1, which the screen page sends as UTF-8", async () => {
    const bar = await renderBar();
    try {
      input.clipboardText = "שלום 😀";
      await bar.click("Paste");
      expect(bar.onCommand.mock.calls).toEqual([[{ type: "paste", text: "שלום 😀" }]]);
      expect(input.alerts).toEqual([]);
    } finally {
      await bar.unmount();
    }
  });

  it("sends nothing while the clipboard is empty or unreadable", async () => {
    const bar = await renderBar();
    try {
      input.clipboardText = "";
      await bar.click("Paste");
      input.clipboardText = new Error("denied");
      await bar.click("Paste");
      expect(bar.onCommand).not.toHaveBeenCalled();
      expect(input.alerts.map((alert) => alert.title)).toEqual([
        "Nothing to paste",
        "Nothing to paste",
      ]);
    } finally {
      await bar.unmount();
    }
  });

  it("waits for the screen page before offering Paste", async () => {
    const bar = await renderBar(null);
    try {
      input.clipboardText = "from phone";
      expect(bar.button("Paste")!.disabled).toBe(true);
    } finally {
      await bar.unmount();
    }
  });

  it("uses a single-line field that the app never writes to", async () => {
    const bar = await renderBar();
    try {
      expect(input.props.value).toBeUndefined();
      expect(input.props.multiline).toBeUndefined();
      expect(input.props.autoCorrect).toBe(false);
      expect(input.props.autoCapitalize).toBe("none");
      expect(input.props.submitBehavior).toBe("submit");
      await bar.type("ab", "b");
      expect(input.setNativeProps).not.toHaveBeenCalled();
    } finally {
      await bar.unmount();
    }
  });

  it("sends a keystroke reported twice once", async () => {
    const bar = await renderBar();
    try {
      await bar.typeTwice("4", "44");
      expect(bar.onCommand.mock.calls).toEqual([
        [{ type: "text", text: "4" }],
        [{ type: "text", text: "4" }],
      ]);
    } finally {
      await bar.unmount();
    }
  });

  it.each([
    ["Korean", "ㅎ", "하", 1],
    ["Japanese", "にほん", "日本", 3],
    ["Chinese", "ni", "你", 2],
  ])(
    "sends %s composition once and deletes the composed text",
    async (_, draft, composed, count) => {
      const bar = await renderBar();
      try {
        await bar.typeTwice("a", `a${draft}`, `a${composed}`);
        await bar.key("Backspace");
        await bar.typeTwice(`a${composed.slice(0, -1)}`);

        expect(bar.onCommand.mock.calls).toEqual([
          [{ type: "text", text: "a" }],
          [{ type: "text", text: draft }],
          [{ type: "backspace", count }],
          [{ type: "text", text: composed, replacement: true }],
          [{ type: "backspace", count: 1 }],
        ]);
      } finally {
        await bar.unmount();
      }
    },
  );

  it("sends a code typed digit by digit, each reported twice, with corrections and Enter", async () => {
    const bar = await renderBar();
    try {
      await bar.typeTwice("4", "48", "482", "4829", "48291", "482913");
      await bar.key("Backspace");
      await bar.typeTwice("48291");
      await bar.key("Backspace");
      await bar.typeTwice("4829", "48295", "482957");
      await act(async () => input.props.onSubmitEditing());
      expect(bar.onCommand.mock.calls.map(([command]) => command)).toEqual([
        { type: "text", text: "4" },
        { type: "text", text: "8" },
        { type: "text", text: "2" },
        { type: "text", text: "9" },
        { type: "text", text: "1" },
        { type: "text", text: "3" },
        { type: "backspace", count: 1 },
        { type: "backspace", count: 1 },
        { type: "text", text: "5" },
        { type: "text", text: "7" },
        { type: "key", name: "Return" },
      ]);
    } finally {
      await bar.unmount();
    }
  });

  it("sends one Backspace per press with nothing typed, including a held repeat", async () => {
    const bar = await renderBar();
    try {
      await bar.key("Backspace");
      expect(bar.onCommand.mock.calls).toEqual([[{ type: "backspace", count: 1 }]]);
      await bar.key("Backspace");
      await bar.key("Backspace");
      expect(bar.onCommand).toHaveBeenCalledTimes(3);
      await bar.key("a");
      expect(bar.onCommand).toHaveBeenCalledTimes(3);
      await bar.click("Control");
      await bar.key("Backspace");
      expect(bar.onCommand).toHaveBeenLastCalledWith({ type: "backspace", count: 1 });
      expect(bar.button("Control")!.getAttribute("aria-pressed")).toBe("true");
    } finally {
      await bar.unmount();
    }
  });

  it("deletes typed text once when the key press comes before the change", async () => {
    const bar = await renderBar();
    try {
      await bar.type("ab");
      bar.onCommand.mockClear();
      bar.later(100);
      await bar.key("Backspace");
      await bar.key("Backspace");
      await bar.type("a");
      bar.later(100);
      await bar.key("Backspace");
      await bar.type("");
      bar.later(100);
      await bar.key("Backspace");
      expect(bar.onCommand.mock.calls).toEqual([
        [{ type: "backspace", count: 1 }],
        [{ type: "backspace", count: 1 }],
        [{ type: "backspace", count: 1 }],
      ]);
    } finally {
      await bar.unmount();
    }
  });

  it("counts a fast empty-field Backspace after an iOS deletion", async () => {
    const bar = await renderBar();
    try {
      await bar.type("a");
      bar.onCommand.mockClear();
      await bar.key("Backspace");
      await bar.type("");
      bar.later(10);
      await bar.key("Backspace");
      expect(bar.onCommand.mock.calls).toEqual([
        [{ type: "backspace", count: 1 }],
        [{ type: "backspace", count: 1 }],
      ]);
    } finally {
      await bar.unmount();
    }
  });

  it("deletes typed text once when the key press comes after the change", async () => {
    const bar = await renderBar();
    try {
      await bar.type("ab", "a");
      await bar.key("Backspace");
      await bar.type("");
      await bar.key("Backspace");
      expect(bar.onCommand.mock.calls).toEqual([
        [{ type: "text", text: "ab" }],
        [{ type: "backspace", count: 1 }],
        [{ type: "backspace", count: 1 }],
      ]);
      await bar.type("a");
      bar.onCommand.mockClear();
      await bar.type("");
      await bar.key("Backspace");
      expect(bar.onCommand.mock.calls).toEqual([[{ type: "backspace", count: 1 }]]);
      await bar.key("Backspace");
      expect(bar.onCommand).toHaveBeenCalledTimes(2);
      await bar.type("b");
      await bar.type("");
      bar.later(100);
      await bar.key("Backspace");
      expect(bar.onCommand).toHaveBeenCalledTimes(5);
    } finally {
      await bar.unmount();
    }
  });

  it("keeps the caret at the end and rewrites the changed suffix", async () => {
    const bar = await renderBar();
    try {
      await bar.type("482");
      bar.onCommand.mockClear();
      await bar.select(3);
      expect(input.setSelection).not.toHaveBeenCalled();
      await bar.select(1);
      expect(input.setSelection).toHaveBeenCalledWith(3, 3);
      await bar.select(0, 3);
      expect(input.setSelection).toHaveBeenLastCalledWith(3, 3);
      await bar.type("4182");
      await bar.type("41829");
      await bar.type("4182");
      expect(bar.onCommand.mock.calls).toEqual([
        [{ type: "backspace", count: 2 }],
        [{ type: "text", text: "182", replacement: true }],
        [{ type: "text", text: "9" }],
        [{ type: "backspace", count: 1 }],
      ]);
      expect(input.setNativeProps).not.toHaveBeenCalled();
    } finally {
      await bar.unmount();
    }
  });

  it("still sends a Backspace whose selection arrives before its change", async () => {
    const bar = await renderBar();
    try {
      await bar.type("abc");
      bar.onCommand.mockClear();
      await bar.select(2);
      await bar.type("ab");
      expect(bar.onCommand.mock.calls).toEqual([[{ type: "backspace", count: 1 }]]);
      vi.mocked(input.setSelection).mockClear();
      await bar.select(2);
      expect(input.setSelection).not.toHaveBeenCalled();
      expect(input.setNativeProps).not.toHaveBeenCalled();
    } finally {
      await bar.unmount();
    }
  });

  it("closes for good when the screen starts closing", async () => {
    const bar = await renderBar();
    try {
      await bar.click("Show keyboard");
      expect(input.focus).toHaveBeenCalledTimes(1);
      await bar.setActive(false);
      expect(input.blur).toHaveBeenCalledTimes(1);
      await act(async () => input.props.onBlur());
      expect(input.focus).toHaveBeenCalledTimes(1);
      expect(bar.button("Show keyboard")!.getAttribute("aria-pressed")).toBe("false");

      await bar.click("Show keyboard");
      await act(async () => input.props.onBlur());
      expect(input.focus).toHaveBeenCalledTimes(1);
      expect(bar.button("Show keyboard")!.getAttribute("aria-pressed")).toBe("false");
      await bar.type("a", "");
      await bar.key("Backspace");
      await act(async () => input.props.onSubmitEditing());
      for (const key of ["Escape", "Tab", "Left", "Down", "Up", "Right"]) {
        await bar.click(key);
      }
      expect(bar.onCommand).not.toHaveBeenCalled();

      // A release that fails leaves the screen open; the keyboard stays closed until the toggle.
      await bar.setActive(true);
      expect(input.focus).toHaveBeenCalledTimes(1);
      await bar.click("Show keyboard");
      expect(input.focus).toHaveBeenCalledTimes(2);
      expect(bar.button("Hide keyboard")!.getAttribute("aria-pressed")).toBe("true");
      await bar.type("b");
      expect(bar.onCommand).toHaveBeenLastCalledWith({ type: "text", text: "b" });
    } finally {
      await bar.unmount();
    }
  });

  it("closes an open keyboard for Back, for good, and says when none was open", async () => {
    const bar = await renderBar();
    try {
      expect(bar.handle.current?.closeKeyboard()).toBe(false);
      expect(input.blur).not.toHaveBeenCalled();

      await bar.click("Show keyboard");
      input.keyboardVisible = true;
      await bar.setActive(true);
      let closed: boolean | undefined;
      await act(async () => {
        closed = bar.handle.current?.closeKeyboard();
      });
      expect(closed).toBe(true);
      expect(input.blur).toHaveBeenCalledTimes(1);
      expect(input.focus).toHaveBeenCalledTimes(1);
      expect(bar.button("Show keyboard")!.getAttribute("aria-pressed")).toBe("false");
    } finally {
      input.keyboardVisible = false;
      await bar.unmount();
    }
  });

  it("takes focus back while the keyboard is on", async () => {
    const bar = await renderBar();
    try {
      await bar.click("Show keyboard");
      expect(input.focus).toHaveBeenCalledTimes(1);
      await act(async () => input.props.onBlur());
      expect(input.focus).toHaveBeenCalledTimes(2);
      expect(bar.button("Hide keyboard")!.getAttribute("aria-pressed")).toBe("true");
      await bar.click("Tab");
      await bar.type("x");
      expect(input.focus).toHaveBeenCalledTimes(2);
    } finally {
      await bar.unmount();
    }
  });

  it("stays closed after the toggle or unmounting closes it, and stays up in the background", async () => {
    const bar = await renderBar();
    try {
      await bar.click("Show keyboard");
      await bar.click("Hide keyboard");
      expect(input.blur).toHaveBeenCalledTimes(1);
      expect(input.focus).toHaveBeenCalledTimes(1);
      expect(bar.button("Show keyboard")!.getAttribute("aria-pressed")).toBe("false");
      await act(async () => input.props.onBlur());
      expect(input.focus).toHaveBeenCalledTimes(1);

      await bar.click("Tab");
      expect(input.focus).toHaveBeenCalledTimes(1);

      await bar.click("Show keyboard");
      await act(async () => input.appState?.("inactive"));
      await act(async () => input.appState?.("background"));
      await act(async () => input.appState?.("active"));
      expect(input.blur).toHaveBeenCalledTimes(1);
      expect(bar.button("Hide keyboard")!.getAttribute("aria-pressed")).toBe("true");

      const onBlur = input.props.onBlur;
      await bar.unmount();
      onBlur();
      expect(input.focus).toHaveBeenCalledTimes(2);
    } finally {
      await bar.unmount();
    }
  });
});
