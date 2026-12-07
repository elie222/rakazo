// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Handlers = Record<string, (...args: unknown[]) => void>;
const pan = vi.hoisted(() => ({ handlers: {} as Handlers }));
const rpc = vi.hoisted(() => vi.fn());
const props = vi.hoisted(() => ({}) as Record<string, Record<string, unknown>>);

const element = vi.hoisted(
  () =>
    (tag: string, name?: string) =>
    ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      if (name) props[name] = rest;
      return createElement(tag, null, children);
    },
);
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Image: element("span"),
  KeyboardAvoidingView: element("div"),
  Platform: { OS: "ios" },
  ScrollView: element("div"),
  StyleSheet: { create: <T,>(styles: T) => styles, absoluteFill: {} },
  Text: element("span"),
  TextInput: (input: Record<string, unknown>) => {
    props[String(input.accessibilityLabel)] = input;
    return null;
  },
  View: ({ children, onLayout }: { children?: ReactNode; onLayout?: (event: unknown) => void }) => {
    if (onLayout) props.area = { onLayout };
    return createElement("div", null, children);
  },
}));
vi.mock("react-native-gesture-handler", () => {
  const builder: Record<string, unknown> = {};
  for (const name of ["runOnJS", "minDistance", "maxPointers", "enabled"])
    builder[name] = () => builder;
  for (const name of ["onBegin", "onUpdate", "onFinalize"])
    builder[name] = (handler: (...args: unknown[]) => void) => {
      pan.handlers[name] = handler;
      return builder;
    };
  return {
    Gesture: { Pan: () => builder },
    GestureDetector: ({ children }: { children?: ReactNode }) => children,
  };
});
vi.mock("react-native-svg", () => ({
  default: element("div"),
  G: element("div"),
  Polyline: () => null,
  Rect: () => null,
}));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw(strings, ...values),
  }),
}));
vi.mock("../../lib/native/native", () => ({
  useMobileTokens: () => ({ card: "card", foreground: "fg", mutedForeground: "muted" }),
}));
vi.mock("../../lib/query/query", () => ({
  useSave: (options: {
    save: (input: string, send: typeof rpc) => Promise<unknown>;
    onSaved: () => void;
  }) => ({
    pending: false,
    run: (input: string) => void options.save(input, rpc).then(options.onSaved, () => undefined),
  }),
}));
vi.mock("../native/glass-icon-button", () => ({ GlassIconButton: element("div", "undo") }));
vi.mock("../native/native-segmented-control", () => ({
  NativeSegmentedControl: element("div", "tools"),
}));
vi.mock("../native/native-action-button", () => ({
  NativeActionButton: (button: Record<string, unknown>) => {
    props[String(button.label)] = button;
    return null;
  },
}));

import { ImageMarkup } from "./image-markup";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  rpc.mockReset();
});

it("sends the picture and a marked copy, with each note under its mark's number", async () => {
  const onSent = vi.fn();
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <ImageMarkup
        threadTarget={{ groupId: "group" }}
        artifactId="photo"
        uri="file:///photo.jpg"
        natural={{ width: 400, height: 200 }}
        onCancel={vi.fn()}
        onSent={onSent}
      />,
    ),
  );
  // The picture fits a 200 by 100 point area.
  await act(async () =>
    (props.area!.onLayout as (event: unknown) => void)({
      nativeEvent: { layout: { width: 200, height: 100 } },
    }),
  );
  const drag = async (points: [number, number][]) => {
    for (const [index, [x, y]] of points.entries())
      await act(async () => pan.handlers[index ? "onUpdate" : "onBegin"]!({ x, y }));
    await act(async () => pan.handlers.onFinalize!({}, true));
  };
  await act(async () => (props.tools!.onChange as (tool: string) => void)("box"));
  await drag([
    [120, 20],
    [180, 80],
  ]);
  await act(async () => (props.tools!.onChange as (tool: string) => void)("pin"));
  await drag([[50, 90]]);
  expect(props.Send!.disabled).toBe(true);
  await act(async () => (props["Note 1"]!.onChangeText as (text: string) => void)("crop here"));
  rpc.mockResolvedValueOnce({ id: "marked" }).mockResolvedValueOnce({ taskId: "task" });
  await act(async () => (props.Send!.onPress as () => void)());

  expect(rpc).toHaveBeenNthCalledWith(
    1,
    "artifacts/markUp",
    expect.objectContaining({
      groupId: "group",
      artifactId: "photo",
      marks: [
        { kind: "box", from: [0.6, 0.2], to: [0.9, 0.8] },
        { kind: "pin", at: [0.25, 0.9] },
      ],
    }),
  );
  expect(rpc).toHaveBeenNthCalledWith(
    2,
    "threads/send",
    expect.objectContaining({
      groupId: "group",
      artifactIds: ["photo", "marked"],
      text: "1. crop here",
      // As every send with pictures does: the bot's model must take them, and the run gets them.
      imageHandling: "confirm",
    }),
  );
  expect(onSent).toHaveBeenCalled();
  act(() => root.unmount());
});

it("keeps one marked copy and one message when a send is tried again with the same marks", async () => {
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <ImageMarkup
        threadTarget={{ botId: "bot" }}
        artifactId="photo"
        uri="file:///photo.jpg"
        natural={{ width: 200, height: 100 }}
        onCancel={vi.fn()}
        onSent={vi.fn()}
      />,
    ),
  );
  await act(async () =>
    (props.area!.onLayout as (event: unknown) => void)({
      nativeEvent: { layout: { width: 200, height: 100 } },
    }),
  );
  const pin = async (x: number, y: number) => {
    await act(async () => (props.tools!.onChange as (tool: string) => void)("pin"));
    await act(async () => pan.handlers.onBegin!({ x, y }));
    await act(async () => pan.handlers.onFinalize!({}, true));
  };
  const markedNonces = () =>
    rpc.mock.calls
      .filter(([path]) => path === "artifacts/markUp")
      .map(([, input]) => (input as { clientNonce: string }).clientNonce);
  rpc.mockImplementation(async (path: string) => {
    if (path === "artifacts/markUp") return { id: "marked" };
    throw new Error("offline");
  });
  await pin(50, 50);
  await act(async () => (props["Note 1"]!.onChangeText as (text: string) => void)("remove this"));
  await act(async () => (props.Send!.onPress as () => void)());
  await act(async () => (props.Send!.onPress as () => void)());
  const [first, retry] = markedNonces();
  expect(retry).toBe(first);
  const sendNonces = () =>
    rpc.mock.calls
      .filter(([path]) => path === "threads/send")
      .map(([, input]) => (input as { clientNonce: string }).clientNonce);
  const [firstSend, retrySend] = sendNonces();
  expect(retrySend).toBe(firstSend);
  // Different marks are a different copy.
  await pin(20, 20);
  await act(async () => (props.Send!.onPress as () => void)());
  expect(markedNonces().at(-1)).not.toBe(first);
  expect(sendNonces().at(-1)).not.toBe(firstSend);
  act(() => root.unmount());
});

it("leaves no mark when the gesture is cancelled, as when a second finger lands", async () => {
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <ImageMarkup
        threadTarget={{ botId: "bot" }}
        artifactId="photo"
        uri="file:///photo.jpg"
        natural={{ width: 200, height: 100 }}
        onCancel={vi.fn()}
        onSent={vi.fn()}
      />,
    ),
  );
  await act(async () =>
    (props.area!.onLayout as (event: unknown) => void)({
      nativeEvent: { layout: { width: 200, height: 100 } },
    }),
  );
  await act(async () => (props.tools!.onChange as (tool: string) => void)("box"));
  await act(async () => pan.handlers.onBegin!({ x: 20, y: 20 }));
  await act(async () => pan.handlers.onUpdate!({ x: 150, y: 80 }));
  await act(async () => pan.handlers.onFinalize!({}, false));
  expect(props.undo!.disabled).toBe(true);
  await act(async () => pan.handlers.onBegin!({ x: 20, y: 20 }));
  await act(async () => pan.handlers.onUpdate!({ x: 150, y: 80 }));
  await act(async () => pan.handlers.onFinalize!({}, true));
  expect(props.undo!.disabled).toBe(false);
  act(() => root.unmount());
});
