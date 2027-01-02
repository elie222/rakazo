// @vitest-environment ctrl-dom

import { AnswerMentionTargets } from "@rakazo/chat-ui/hooks";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Alert: { alert: vi.fn() },
  Pressable: ({
    children,
    accessibilityLabel,
    accessibilityState,
    onPress,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityState?: { selected?: boolean };
    onPress?: () => void;
  }) =>
    createElement(
      "button",
      {
        type: "button",
        "aria-label": accessibilityLabel,
        "aria-pressed": accessibilityState?.selected ? "true" : "false",
        onClick: onPress,
      },
      children,
    ),
  ScrollView: ({ children }: { children: ReactNode }) => children,
  StyleSheet: { create: <T,>(styles: T) => styles },
  Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
  TextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
    onSelectionChange,
    onSubmitEditing,
  }: {
    accessibilityLabel?: string;
    value?: string;
    onSelectionChange?: (event: {
      nativeEvent: { selection: { start: number; end: number } };
    }) => void;
    onChangeText?: (text: string) => void;
    onSubmitEditing?: () => void;
  }) =>
    createElement("input", {
      "aria-label": accessibilityLabel,
      value: value ?? "",
      onClick: ({ currentTarget }: { currentTarget: HTMLInputElement }) => {
        const start = currentTarget.selectionStart!;
        onSelectionChange?.({ nativeEvent: { selection: { start, end: start } } });
      },
      onChange: (event: { target: { value: string } }) => onChangeText?.(event.target.value),
      onKeyDown: (event: { key: string }) => {
        if (event.key === "Enter") onSubmitEditing?.();
      },
    }),
  View: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));
vi.mock("../../lib/native/native", () => ({ native: {}, useMobileTokens: () => ({}) }));
vi.mock("../bots/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("../integrations/connector-icon", () => ({ ConnectorIcon: () => null }));
vi.mock("../native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../native/native-action-button", () => ({
  NativeActionButton: ({ label }: { label: string }) =>
    createElement("button", { type: "button" }, label),
}));

import { AskActions } from "./AskActions";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("offers Always allow only when the approval card does", async () => {
  const actions = [
    { id: "allow", label: "Allow once" },
    { id: "always", label: "Always allow this tool" },
    { id: "deny", label: "Deny" },
  ];
  const show = (shown: typeof actions) =>
    act(async () =>
      root.render(<AskActions actions={shown} approval onAnswer={async () => undefined} />),
    );
  const labels = () => [...container.querySelectorAll("button")].map((item) => item.textContent);
  await show(actions);
  expect(labels()).toEqual(["Allow once", "Always allow this tool", "Deny"]);
  await show(actions.filter((action) => action.id !== "always"));
  expect(labels()).toEqual(["Allow once", "Deny"]);
});

it("lists a question's options as rows and marks the chosen one", async () => {
  const onAnswer = vi.fn(async () => undefined);
  const actions = [
    { id: "research", label: "Research markets" },
    { id: "draft", label: "Draft emails" },
  ];
  await act(async () =>
    root.render(<AskActions actions={actions} approval={false} onAnswer={onAnswer} />),
  );
  const rows = () => [...container.querySelectorAll("button")];
  expect(rows().map((row) => row.getAttribute("aria-label"))).toEqual([
    "Research markets",
    "Draft emails",
    "Something else",
  ]);
  await act(async () => rows()[1]?.click());
  expect(onAnswer).toHaveBeenCalledWith("draft");

  await act(async () =>
    root.render(
      <AskActions
        actions={actions}
        approval={false}
        disabled
        selectedAnswer="draft"
        onAnswer={onAnswer}
      />,
    ),
  );
  expect(rows().map((row) => row.getAttribute("aria-label"))).toEqual(["Draft emails"]);
  expect(rows().map((row) => row.getAttribute("aria-pressed"))).toEqual(["true"]);

  await act(async () =>
    root.render(
      <AskActions
        actions={actions}
        approval={false}
        disabled
        selectedAnswer="something typed in the chat"
        answerIsSeparate
        onAnswer={onAnswer}
      />,
    ),
  );
  expect(rows().map((row) => row.getAttribute("aria-pressed"))).toEqual(["false", "false"]);
});

it("lets the user type a custom answer via Something else", async () => {
  const onAnswer = vi.fn(async () => undefined);
  const actions = [
    { id: "research", label: "Research markets" },
    { id: "draft", label: "Draft emails" },
  ];
  await act(async () =>
    root.render(
      <AnswerMentionTargets value={[{ kind: "bot", id: "weekly", name: "Weekly Reports" }]}>
        <AskActions actions={actions} approval={false} onAnswer={onAnswer} />
      </AnswerMentionTargets>,
    ),
  );

  const other = container.querySelector<HTMLButtonElement>('button[aria-label="Something else"]');
  expect(other).not.toBeNull();
  await act(async () => other!.click());

  const input = container.querySelector<HTMLInputElement>('input[aria-label="Something else"]');
  expect(input).not.toBeNull();
  const edit = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const move = (offset: number) =>
    act(async () => {
      input!.setSelectionRange(offset, offset);
      input!.click();
    });
  const bot = () =>
    container.querySelector<HTMLButtonElement>('button[aria-label="@Weekly Reports"]');
  await edit("Ask  now");
  // Native selection may arrive before the text containing the edit.
  await move(7);
  await edit("Ask @we now");
  expect(bot()).not.toBeNull();
  await act(async () => bot()!.click());
  expect(input!.value).toBe("Ask @Weekly Reports now");
  expect(onAnswer).not.toHaveBeenCalled();
  await move("Ask @Weekly Reports ".length);
  expect(bot()).toBeNull();
  await move(7);
  expect(bot()).not.toBeNull();
  const send = container.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
  expect(send).not.toBeNull();
  await act(async () => send!.click());

  expect(onAnswer).toHaveBeenCalledWith("Ask @Weekly Reports now");
});
