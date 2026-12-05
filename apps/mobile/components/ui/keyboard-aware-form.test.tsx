// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CallKeyboardContext } from "../../lib/calls/call-keyboard-context";
import { KeyboardAwareForm } from "./keyboard-aware-form";

const scroll = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }));

vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAwareScrollView: (props: Record<string, unknown>) => {
    scroll.props = props;
    return null;
  },
}));

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => vi.unstubAllGlobals());

function render(call: boolean) {
  const root = createRoot(document.createElement("div"));
  act(() =>
    root.render(
      <CallKeyboardContext.Provider value={call}>
        <KeyboardAwareForm keyboardDismissMode="on-drag" />
      </CallKeyboardContext.Provider>,
    ),
  );
  const props = scroll.props!;
  act(() => root.unmount());
  return props;
}

it("lifts the focused field above the keyboard and passes the caller's props through", () => {
  expect(render(false)).toMatchObject({
    enabled: true,
    keyboardShouldPersistTaps: "handled",
    keyboardDismissMode: "on-drag",
  });
});

it("steps aside while the root already avoids the keyboard for call controls", () => {
  expect(render(true)).toMatchObject({ enabled: false });
});
