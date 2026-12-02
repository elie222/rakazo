// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CallKeyboardFrame } from "./call-keyboard-frame";

const { platform, keyboardHeight } = vi.hoisted(() => ({
  platform: { OS: "android" as "android" | "ios" },
  keyboardHeight: { value: -320 },
}));

vi.mock("react-native", () => ({
  Platform: platform,
}));

vi.mock("react-native-keyboard-controller", () => ({
  useKeyboardContext: () => ({ reanimated: { height: keyboardHeight } }),
  KeyboardAvoidingView: ({ enabled, children }: { enabled?: boolean; children?: ReactNode }) =>
    createElement("div", { "data-kav-enabled": String(Boolean(enabled)) }, children),
}));

vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({ style, children }: { style?: unknown; children?: ReactNode }) =>
      createElement("div", { "data-animated-style": JSON.stringify(style) }, children),
  },
  useAnimatedStyle: (fn: () => Record<string, number>) => fn(),
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  platform.OS = "android";
  keyboardHeight.value = -320;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("resets Android bottom padding to zero when a call ends with the keyboard open", () => {
  act(() => root.render(<CallKeyboardFrame call={true}>content</CallKeyboardFrame>));
  const animated = container.querySelector("[data-animated-style]");
  const kav = container.querySelector("[data-kav-enabled]");
  expect(kav?.getAttribute("data-kav-enabled")).toBe("false");
  expect(animated?.getAttribute("data-animated-style")).toContain('"paddingBottom":320');

  act(() => root.render(<CallKeyboardFrame call={false}>content</CallKeyboardFrame>));
  expect(kav?.getAttribute("data-kav-enabled")).toBe("false");
  expect(animated?.getAttribute("data-animated-style")).toContain('"paddingBottom":0');
});

it("keeps KeyboardAvoidingView enabled on iOS while a call is active", () => {
  platform.OS = "ios";
  act(() => root.render(<CallKeyboardFrame call={true}>content</CallKeyboardFrame>));
  const animated = container.querySelector("[data-animated-style]");
  const kav = container.querySelector("[data-kav-enabled]");
  expect(kav?.getAttribute("data-kav-enabled")).toBe("true");
  expect(animated?.getAttribute("data-animated-style")).toContain('"paddingBottom":0');
});
