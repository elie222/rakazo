// @vitest-environment ctrl-dom

import { act, createElement, useRef } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KEYBOARD_SETTLE_MS, useThreadKeyboard } from "./thread-keyboard";

type Handler = (event: { progress: number; height: number }) => void;

const mocks = vi.hoisted(() => ({
  visible: false,
  stateHeight: 0,
  contextHeight: { value: 0 },
  handlers: {} as Record<string, Handler | undefined>,
  input: { value: null as object | null },
  reaction: null as null | (() => void),
}));

vi.mock("react-native-keyboard-controller", () => ({
  KeyboardController: {
    isVisible: () => mocks.visible,
    state: () => ({ height: mocks.stateHeight }),
  },
  useKeyboardContext: () => ({
    reanimated: { height: mocks.contextHeight },
  }),
  useKeyboardHandler: (handlers: Record<string, Handler>) => {
    mocks.handlers = handlers;
  },
  useReanimatedFocusedInput: () => ({ input: mocks.input }),
}));

vi.mock("react-native-reanimated", () => ({
  useSharedValue: <T,>(value: T) => useRef({ value }).current,
  useAnimatedReaction: <T,>(prepare: () => T, react: (current: T, previous: T | null) => void) => {
    const previous = useRef<T | null>(null);
    mocks.reaction = () => {
      const current = prepare();
      react(current, previous.current);
      previous.current = current;
    };
  },
}));

vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
}));

let root: Root;
let keyboard: ReturnType<typeof useThreadKeyboard>;

function Probe({ restoreOnFocus = false }: { restoreOnFocus?: boolean }) {
  keyboard = useThreadKeyboard({ restoreOnFocus });
  return null;
}

function focus(focused: boolean) {
  mocks.input.value = focused ? { target: 1 } : null;
  act(() => mocks.reaction?.());
}

function keyboardEnd(progress: number) {
  const height = progress * 300;
  mocks.contextHeight.value = -height;
  act(() => mocks.handlers.onEnd?.({ progress, height }));
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.visible = false;
  mocks.stateHeight = 0;
  mocks.contextHeight.value = 0;
  mocks.input.value = null;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Probe)));
  act(() => mocks.reaction?.());
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe("useThreadKeyboard", () => {
  it("keeps the focused frame when settle fires before focus commits", () => {
    act(() => vi.advanceTimersByTime(KEYBOARD_SETTLE_MS - 1));
    act(() => {
      focus(true);
      keyboardEnd(1);
      vi.advanceTimersByTime(1);
    });
    expect(keyboard.height.value).toBe(300);
    expect(keyboard.progress.value).toBe(1);
  });

  it("follows the keyboard while an input is focused", () => {
    focus(true);
    keyboardEnd(1);
    act(() => vi.advanceTimersByTime(KEYBOARD_SETTLE_MS * 2));
    expect(keyboard.progress.value).toBe(1);
    expect(keyboard.height.value).toBe(300);
  });

  it("zeros progress and height when the keyboard hides without a hide event", () => {
    focus(true);
    keyboardEnd(1);
    focus(false);
    act(() => vi.advanceTimersByTime(KEYBOARD_SETTLE_MS));
    expect(keyboard.progress.value).toBe(0);
    expect(keyboard.height.value).toBe(0);
  });

  it("restarts the settle timer when a keyboard event arrives while nothing is focused", () => {
    // Initial mount settle fires while keyboard is closed.
    act(() => vi.advanceTimersByTime(KEYBOARD_SETTLE_MS));
    // Later, a sheet or another screen opens and hides the keyboard without focusing the thread.
    keyboardEnd(1);
    expect(keyboard.height.value).toBe(300);
    act(() => vi.advanceTimersByTime(KEYBOARD_SETTLE_MS));
    expect(keyboard.progress.value).toBe(0);
    expect(keyboard.height.value).toBe(0);
  });

  it("ignores stale context height on mount when KeyboardController reports not visible", () => {
    act(() => root.unmount());
    mocks.visible = false;
    mocks.contextHeight.value = -336;
    root = createRoot(document.createElement("div"));
    act(() => root.render(createElement(Probe)));
    expect(keyboard.progress.value).toBe(0);
    expect(keyboard.height.value).toBe(0);
  });

  it("does not lower the keyboard when focus moves to another input", () => {
    focus(true);
    keyboardEnd(1);
    focus(false);
    focus(true);
    act(() => vi.advanceTimersByTime(KEYBOARD_SETTLE_MS));
    expect(keyboard.progress.value).toBe(1);
    expect(keyboard.height.value).toBe(300);
  });

  it("tracks the keyboard again when it next shows", () => {
    focus(true);
    keyboardEnd(1);
    focus(false);
    act(() => vi.advanceTimersByTime(KEYBOARD_SETTLE_MS));
    act(() => mocks.handlers.onMove?.({ progress: 1, height: 300 }));
    expect(keyboard.progress.value).toBe(1);
    expect(keyboard.height.value).toBe(300);
  });

  it("restores live context height on Android when an input focuses under a keyboard that stayed up", () => {
    act(() => root.unmount());
    mocks.visible = true;
    root = createRoot(document.createElement("div"));
    act(() => root.render(createElement(Probe, { restoreOnFocus: true })));
    act(() => mocks.reaction?.());

    focus(true);
    keyboardEnd(1);
    focus(false);
    act(() => vi.advanceTimersByTime(KEYBOARD_SETTLE_MS));
    expect(keyboard.height.value).toBe(0);

    focus(true);
    expect(keyboard.progress.value).toBe(1);
    expect(keyboard.height.value).toBe(300);
  });

  it("does not restore stale context height on Android focus when KeyboardController reports hidden", () => {
    act(() => root.unmount());
    mocks.visible = false;
    mocks.contextHeight.value = -300;
    root = createRoot(document.createElement("div"));
    act(() => root.render(createElement(Probe, { restoreOnFocus: true })));
    act(() => mocks.reaction?.());

    focus(true);
    expect(keyboard.progress.value).toBe(0);
    expect(keyboard.height.value).toBe(0);
  });
});

it("settles a missed hide when focus and blur commit together after idle", () => {
  act(() => vi.advanceTimersByTime(KEYBOARD_SETTLE_MS));
  act(() => {
    focus(true);
    keyboardEnd(1);
    focus(false);
  });
  expect(keyboard.height.value).toBe(300);
  act(() => vi.advanceTimersByTime(KEYBOARD_SETTLE_MS));
  expect(keyboard.height.value).toBe(0);
  expect(keyboard.progress.value).toBe(0);
});
