// @vitest-environment jsdom

import type { CardAnswer, LoginFieldInput } from "@rakazo/contracts";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import type { CSSProperties, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AskActions } from "../../components/cards/AskActions";
import type { MobileMessage } from "../api/mobile-types";
import { messageRowLayout } from "../messages/message-row-layout";
import { ThreadColumnLayoutContext } from "../thread/scroll/thread-column";
import { answerThreadMessage } from "../thread/thread-answer";

vi.mock("../native/haptics", () => ({
  hapticImpact: vi.fn(),
  hapticSelection: vi.fn(),
  hapticSuccess: vi.fn(),
}));

type SheetProps = {
  destination: string;
  pending: boolean;
  onClose: () => void;
  loginFields: readonly string[] | undefined;
  onSave: (fields: LoginFieldInput[], remember: boolean) => Promise<void>;
  onDismiss?: () => Promise<void>;
};
let sheet: SheetProps;
type EditorProps = {
  kind: string;
  ask?: boolean;
  title?: string;
  onClose: () => void;
  onSave: (save: { value?: string }) => Promise<void>;
};
let editor: EditorProps;

vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  const flatten = (style: unknown): CSSProperties =>
    Array.isArray(style)
      ? Object.assign({}, ...style.map(flatten))
      : ((style as CSSProperties) ?? {});
  return {
    ActivityIndicator: () => null,
    Platform: { OS: "ios" },
    Pressable: ({
      children,
      onPress,
      disabled,
      accessibilityRole,
      accessibilityState,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      disabled?: boolean;
      accessibilityRole?: string;
      accessibilityState?: { selected?: boolean; checked?: boolean };
    }) =>
      createElement(
        "button",
        {
          type: "button",
          onClick: onPress,
          disabled,
          role: accessibilityRole,
          "aria-checked": accessibilityState?.checked,
          "data-row": "true",
          "data-selected": accessibilityState?.selected?.toString(),
        },
        children,
      ),
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
    View: ({ children, style }: { children?: ReactNode; style?: unknown }) =>
      createElement("div", { style: flatten(style) }, children),
    Text: ({
      children,
      numberOfLines,
      style,
    }: {
      children?: ReactNode;
      numberOfLines?: number;
      style?: { color?: string; fontWeight?: string; marginTop?: number };
    }) =>
      createElement(
        "span",
        {
          "data-lines": numberOfLines,
          "data-color": style?.color,
          "data-weight": style?.fontWeight,
          "data-spacing": style?.marginTop,
        },
        children,
      ),
    TextInput: ({
      accessibilityLabel,
      style,
      onChangeText,
    }: {
      accessibilityLabel?: string;
      style?: unknown;
      onChangeText: (value: string) => void;
    }) =>
      createElement("input", {
        "aria-label": accessibilityLabel,
        style: flatten(style),
        onChange: (event: { target: { value: string } }) => onChangeText(event.target.value),
      }),
  };
});

const saveDraft = vi.hoisted(() => vi.fn(() => true));
vi.mock("../native/native", () => ({
  native: { fill: "fill" },
  useResolvedAppearance: () => "light",
  useMobileTokens: () => ({ success: "success", mutedForeground: "muted" }),
}));

vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({ foreground: "foreground" }) }));

vi.mock("../../components/native/native-action-button", async () => {
  const { createElement } = await import("react");
  return {
    NativeActionButton: ({
      label,
      onPress,
      disabled,
      prominence = "primary",
      selected,
      fill,
      style,
    }: {
      label: string;
      onPress: () => void;
      disabled?: boolean;
      prominence?: string;
      selected?: boolean;
      fill?: boolean;
      style?: CSSProperties;
    }) =>
      createElement(
        "button",
        {
          type: "button",
          onClick: onPress,
          disabled,
          "data-prominence": prominence,
          "data-selected": selected?.toString(),
          "data-fill": fill,
          style,
        },
        label,
      ),
  };
});

vi.mock("../../components/vault/vault-tile", () => ({
  VaultTile: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../components/native/native-symbol", () => ({ NativeSymbol: () => null }));

vi.mock("../../components/vault/vault-item-editor", async () => {
  const { createElement } = await import("react");
  return {
    VaultItemEditor: (props: EditorProps) => {
      editor = props;
      return createElement("div", { "data-editor": props.kind });
    },
  };
});

vi.mock("../../components/cards/secret-ask-sheet", async () => {
  const { createElement } = await import("react");
  return {
    SecretAskSheet: (props: SheetProps) => {
      sheet = props;
      return createElement("div", { "data-sheet": true }, props.destination);
    },
  };
});

vi.mock("@rakazo/chat-ui/native", () => ({ ChatMarkdown: () => null }));
vi.mock("../api/api", () => ({ currentApiBase: () => "https://api.example.test" }));
vi.mock("../composer/composer-draft", () => ({
  readComposerDraft: () => ({ text: "", bindings: [] }),
  writeComposerDraft: saveDraft,
}));

import { AskBlock } from "../../components/thread/ask-block";

type AskBlockProps = Parameters<typeof AskBlock>[0];
type Ask = AskBlockProps["ask"];

const longTitle = "Sign in to the example account so I can finish the export you asked for";
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function render(
  ask: Record<string, unknown>,
  onAnswer: AskBlockProps["onAnswer"] = async () => undefined,
  onDismiss: () => Promise<void> = async () => undefined,
  answerIsSeparate?: boolean,
) {
  await act(async () =>
    root.render(
      <AskBlock
        ask={{ kind: "ask", text: longTitle, status: "pending", ...ask } as Ask}
        messageId="message-1"
        userId="user-1"
        canAnswer
        answerIsSeparate={answerIsSeparate}
        canDismiss
        onAnswer={onAnswer}
        onDismiss={onDismiss}
        actionProps={{}}
      />,
    ),
  );
  return container.querySelector("span")!;
}

it("keeps an answered question without repeating the user's reply or leaving answer controls", async () => {
  await render({ status: "answered", answer: "Help with my project" });
  expect(container.textContent).toContain("Help with my project");
  await render({ status: "answered", answer: "Help with my project" }, undefined, undefined, true);
  expect(container.textContent).toBe(longTitle);
  expect(container.querySelector("span")?.dataset.color).toBe("muted");
  expect(container.querySelector("input")).toBeNull();
  expect(container.querySelector("button")).toBeNull();
});

it("saves the step and given answers as the user's draft", async () => {
  const option = (id: string) => ({ id, label: `Option ${id}` });
  await render({
    text: "1. Which city?\n2. Which day?",
    questions: [
      { text: "Which city?", options: [option("a"), option("b")] },
      { text: "Which day?", options: [option("c"), option("d")] },
    ],
  });
  for (const label of ["Option b", "Next"])
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent?.endsWith(label))!
        .click(),
    );
  expect(saveDraft).toHaveBeenLastCalledWith(
    expect.objectContaining({ userId: "user-1", threadKey: "ask:message-1" }),
    JSON.stringify({
      step: 1,
      drafts: [
        { picked: ["b"], customOpen: false, customDraft: "" },
        { picked: [], customOpen: false, customDraft: "" },
      ],
    }),
    [],
  );
});

it("says a card with several questions is closed only when nobody can answer it", async () => {
  const question = { text: "Which city?", options: [{ id: "a", label: "Berlin" }] };
  const ask = { kind: "ask", text: "1. Which city?", status: "pending", questions: [question] };
  const show = (closed: boolean) =>
    act(async () =>
      root.render(
        <AskBlock
          ask={ask as Ask}
          messageId="message-1"
          userId="user-1"
          canAnswer={false}
          closed={closed}
          canDismiss={false}
          onAnswer={async () => undefined}
          onDismiss={async () => undefined}
          actionProps={{}}
        />,
      ),
    );
  await show(false);
  expect(container.textContent).toBe("1. Which city?");
  await show(true);
  expect(container.textContent).toBe("1. Which city?No longer active");
});

it("never shows a formatted detail as raw text on a card with several questions", async () => {
  const questions = [{ text: "Which city?", options: [{ id: "a", label: "Berlin" }] }];
  const ask = { text: "1. Which city?", questions, detail: "**May**", detailMarkdown: true };
  const answers = [{ selectedIds: ["a"] }];
  for (const state of [
    {},
    { status: "answered", answer: "Berlin" },
    { status: "answered", answers },
  ]) {
    await render({ ...ask, ...state });
    expect(container.textContent).toContain("Which city?");
    expect(container.textContent).not.toContain("**");
  }
});

it("sends the answers to several questions together", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const onAnswer = vi.fn(async () => undefined);
  const options = (first: number) => [
    { id: `choice-${first}`, label: `Option ${first}` },
    { id: `choice-${first + 1}`, label: `Option ${first + 1}` },
  ];
  await render(
    {
      text: "1. Which city?\n2. Which day?",
      questions: [
        { text: "Which city?", options: options(1) },
        { text: "Which day?", options: options(3) },
      ],
    },
    onAnswer,
  );
  const tap = (label: string) =>
    act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent?.endsWith(label))!
        .click(),
    );
  const press = async (label: string) => {
    await tap(label);
    vi.advanceTimersByTime(300);
  };
  expect(container.textContent).toContain("1 of 2");
  await tap("Option 1");
  await tap("Option 2");
  // The second tap of a double tap finds another question there.
  await tap("Next");
  await tap("Skip");
  await tap("Option 4");
  vi.advanceTimersByTime(300);
  expect(container.querySelector('[data-selected="true"]')).toBeNull();
  await press("Send");
  expect(onAnswer).not.toHaveBeenCalled();
  await press("Back");
  expect(
    [...container.querySelectorAll("[data-row]")]
      .slice(0, 2)
      .map((row) => row.getAttribute("data-selected")),
  ).toEqual(["false", "true"]);
  await press("Next");
  // The question stays, so nothing holds Send back.
  await tap("Skip");
  await tap("Send");
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({
    answers: [{ selectedIds: ["choice-2"] }, { selectedIds: [] }],
  });
  expect(container.querySelector("button")).toBeNull();
  expect(container.textContent).toBe("Which city?Option 2Which day?Skipped");
});

it("shows the full login request and site on the card", async () => {
  const login = await render({
    input: "secret",
    purpose: "password",
    credential: {
      name: "example_login",
      origin: "https://login.example.test",
      auth: { type: "login" },
    },
  });
  expect(login.textContent).toBe(longTitle);
  expect(login.dataset.lines).toBeUndefined();
  expect(state("login.example.test")?.dataset).toBeDefined();
  expect(state("login.example.test")?.dataset.lines).toBeUndefined();
  expect(container.textContent).not.toContain("https://");
  expect(container.querySelector("input")).toBeNull();
  expect(container.querySelector("button")?.textContent).toBe("Continue");
});

it("shows the full request on an inline credential card", async () => {
  const text =
    "Repository access token for example/project (needs permission to read issues, edit files, and open pull requests)";
  const title = await render({
    text,
    input: "secret",
    purpose: "api_key",
    credential: { name: "repo-token", origin: "", auth: { type: "command" } },
  });
  expect(title.textContent).toBe(text);
  expect(title.dataset.lines).toBeUndefined();
});

const loginAsk = {
  input: "secret",
  purpose: "password",
  credential: {
    name: "example_login",
    origin: "https://login.example.test",
    auth: { type: "login" },
  },
};

const loginAnswer = [
  { label: "Username", value: "example-user", hidden: false },
  { label: "Password", value: "example-password", hidden: true },
];

async function openSheet() {
  await act(async () => container.querySelector("button")!.click());
  expect(sheet.destination).toBe("login.example.test");
}

it("asks for a login card's fields and answers with them and an empty answer", async () => {
  const onAnswer = vi.fn(async () => undefined);
  await render({ ...loginAsk, loginFields: ["Email", "PIN"] }, onAnswer);
  await openSheet();
  expect(sheet.loginFields).toEqual(["Email", "PIN"]);

  await act(async () => sheet.onSave(loginAnswer, true));
  expect(onAnswer).toHaveBeenCalledWith("", loginAnswer);
  expect(container.textContent).toContain("Saved");
});

it("answers a login with Save to Vault off for this run only and reads Sent", async () => {
  const onAnswer = vi.fn(async () => undefined);
  await render(loginAsk, onAnswer);
  await openSheet();

  await act(async () => sheet.onSave(loginAnswer, false));
  expect(onAnswer).toHaveBeenCalledWith("", loginAnswer, false);
  expect(state("Sent")?.dataset.color).toBe("muted");
  expect(container.textContent).not.toContain("Saved");
});

it("leaves a login card without requested fields to the default labels", async () => {
  await render(loginAsk);
  await openSheet();
  expect(sheet.loginFields).toBeUndefined();
});

it("closes an open login sheet once the viewer is no longer the run's user", async () => {
  const renderAs = (canDismiss: boolean) =>
    act(async () =>
      root.render(
        <AskBlock
          messageId="message-1"
          userId="user-1"
          ask={{ kind: "ask", text: longTitle, status: "pending", ...loginAsk } as Ask}
          canAnswer
          canDismiss={canDismiss}
          onAnswer={async () => undefined}
          onDismiss={async () => undefined}
          actionProps={{}}
        />,
      ),
    );
  await render(loginAsk);
  await openSheet();
  expect(sheet.pending).toBe(true);

  // The sheet clears its own fields before it closes, so it is told the card is no longer pending.
  await renderAs(false);
  expect(container.querySelector("[data-sheet]")).not.toBeNull();
  expect(sheet.pending).toBe(false);
  await act(async () => sheet.onClose());
  expect(container.querySelector("[data-sheet]")).toBeNull();
  expect(container.querySelectorAll("button")).toHaveLength(0);

  await renderAs(true);
  expect(container.querySelector("[data-sheet]")).toBeNull();
});

it("keeps a reopened sheet open when an earlier save completes", async () => {
  let complete!: Deferred;
  await render(loginAsk, () => {
    complete = deferred();
    return complete.promise;
  });
  await openSheet();
  const first = sheet;
  let saving!: Promise<void>;
  await act(async () => {
    saving = first.onSave(loginAnswer, true);
  });
  await act(async () => first.onClose());
  await openSheet();
  await act(async () => {
    complete.resolve();
    await saving;
  });
  // The earlier save does not close the reopened sheet itself; it tells it the card is answered,
  // so the sheet runs its own clearing steps before it closes.
  expect(container.querySelector("[data-sheet]")).not.toBeNull();
  expect(sheet.pending).toBe(false);
  expect(container.textContent).toContain("Saved");
  await act(async () => first.onClose());
  expect(container.querySelector("[data-sheet]")).not.toBeNull();
  await act(async () => sheet.onClose());
  expect(container.querySelector("[data-sheet]")).toBeNull();
  expect(container.querySelector("button")).toBeNull();
});

it("closes the current sheet and keeps the card saved when refresh fails", async () => {
  const refresh = vi.fn().mockRejectedValue(new Error("offline"));
  const rpc = vi.fn().mockResolvedValue(undefined);
  await render(loginAsk, () =>
    answerThreadMessage(
      {
        botId: "bot-1",
        groupId: undefined,
        readOnly: false,
        rpc,
        isCurrentTarget: () => true,
        isFocused: () => true,
        refresh,
        markRead: vi.fn(),
      },
      { id: "message-1", runId: "run-1" },
      "example-password",
    ),
  );
  await openSheet();
  await act(async () => sheet.onSave(loginAnswer, true));
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(container.querySelector("[data-sheet]")).toBeNull();
  expect(container.textContent).toContain("Saved");
  expect(container.textContent).not.toContain("Could not send answer");
  expect(container.querySelector("button")).toBeNull();
});

for (const [type, destination] of [
  ["card", "Card"],
  ["contact", "Contact"],
] as const) {
  it(`fills a ${type} in the vault editor and answers with its encoded value`, async () => {
    const onAnswer = vi.fn(async () => undefined);
    await render(
      {
        input: "secret",
        purpose: "password",
        credential: { name: "home", origin: "", auth: { type } },
      },
      onAnswer,
    );
    expect(container.textContent).toContain(destination);
    expect(container.querySelector("input")).toBeNull();
    await act(async () => button("Continue").click());
    expect(editor).toMatchObject({ kind: type, ask: true, title: longTitle });

    await act(async () => editor.onSave({ value: '{"city":"Paris"}' }));
    expect(onAnswer).toHaveBeenCalledWith('{"city":"Paris"}');
    expect(container.textContent).toContain("Saved");
    expect(container.querySelector("[data-editor]")).toBeNull();
    expect(buttons()).toEqual([]);
  });
}

function buttons() {
  return [...container.querySelectorAll("button")].map((item) => item.textContent);
}

function button(label: string) {
  return [...container.querySelectorAll("button")].find((item) => item.textContent === label)!;
}

it("dismisses an inline secret card without sending a value", async () => {
  const onAnswer = vi.fn(async () => undefined);
  const onDismiss = vi.fn(async () => undefined);
  await render({ input: "secret", purpose: "otp" }, onAnswer, onDismiss);
  expect(buttons()).toEqual(["Dismiss", "Save"]);

  await act(async () => button("Dismiss").click());

  expect(onDismiss).toHaveBeenCalledTimes(1);
  expect(onAnswer).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Dismissed");
  expect(container.querySelector("input")).toBeNull();
  expect(buttons()).toEqual([]);
});

it("keeps the card open with a generic error when a dismissal fails", async () => {
  await render({ input: "secret", purpose: "otp" }, undefined, async () => {
    throw new Error("server detail");
  });

  await act(async () => button("Dismiss").click());

  expect(container.textContent).toContain("Could not send answer");
  expect(container.textContent).not.toContain("server detail");
  expect(container.textContent).not.toContain("Dismissed");
  expect(container.querySelector("input")).not.toBeNull();
});

function state(text: string) {
  return [...container.querySelectorAll("span")].find((item) => item.textContent === text);
}

it("shows a dismissed secret card as a muted Dismissed and a saved one as Saved", async () => {
  await render({ input: "secret", status: "answered", answer: "", dismissed: true });
  expect(state("Dismissed")?.dataset.color).toBe("muted");
  // A card's status line is medium, like every card status.
  expect(state("Dismissed")?.dataset.weight).toBe("500");
  expect(state("Dismissed")?.dataset.spacing).toBe("12");
  await render({ input: "secret", status: "answered", answer: "" });
  expect(state("Saved")?.dataset.color).toBe("success");
  expect(container.textContent).not.toContain("Dismissed");
  // A login used for this run only reads Sent, also once the card is reloaded.
  await render({ input: "secret", status: "answered", answer: "", remembered: false });
  expect(state("Sent")?.dataset.color).toBe("success");
});

it("leaves ordinary question answers to the composer", async () => {
  await render({});
  expect(buttons()).toEqual([]);
  expect(container.querySelector("input")).toBeNull();
});

it("keeps Dismiss out of a login card and offers it in the sheet", async () => {
  const onAnswer = vi.fn(async () => undefined);
  const onDismiss = vi.fn(async () => undefined);
  await render(loginAsk, onAnswer, onDismiss);
  expect(buttons()).toEqual(["Continue"]);
  await act(async () => button("Continue").click());
  await act(async () => sheet.onDismiss!());
  expect(onDismiss).toHaveBeenCalledTimes(1);
  expect(onAnswer).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Dismissed");
  expect(buttons()).toEqual([]);
});

it("lets the card's buttons wrap instead of overflowing at large text sizes", async () => {
  await render({ input: "secret", purpose: "otp" });
  const row = button("Dismiss").parentElement!;
  expect(row.style.flexDirection).toBe("row");
  expect(row.style.flexWrap).toBe("wrap");
});

for (const input of ["secret", "login"]) {
  it.each([true, false])(`gates only ${input} dismissal: %s`, async (canDismiss) => {
    const block = {
      kind: "ask" as const,
      text: "Secret",
      input: "secret" as const,
      status: "pending" as const,
      ...(input === "login"
        ? {
            credential: {
              name: "example",
              origin: "https://example.test",
              auth: { type: "login" as const },
            },
          }
        : {}),
    };
    await act(async () =>
      root.render(
        <AskBlock
          messageId="message-1"
          userId="user-1"
          ask={block}
          canAnswer
          canDismiss={canDismiss}
          onAnswer={async () => {}}
          onDismiss={async () => {}}
          actionProps={{}}
        />,
      ),
    );
    const labels = [...container.querySelectorAll("button")].map((button) => button.textContent);
    // A login is filled in only by the run's user, and dismissed from its sheet; see the
    // credential card test below.
    if (input === "login") {
      expect(labels.includes("Dismiss")).toBe(false);
      expect(labels.includes("Continue")).toBe(canDismiss);
      return;
    }
    expect(labels.includes("Dismiss")).toBe(canDismiss);
    expect(labels.includes("Save")).toBe(true);
  });
}

it("stretches the secret field and enables Save only with input", async () => {
  await render({ input: "secret", purpose: "otp" });
  expect(container.firstElementChild?.getAttribute("style")).toContain("width: 100%");
  const input = container.querySelector("input")!;
  expect(input.style.alignSelf).toBe("stretch");
  expect(button("Save").disabled).toBe(true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "example-code",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(button("Save").disabled).toBe(false);
});

it("fills the message column only for secret asks, including answered and login asks", async () => {
  const isWideAskBlock = (blocks: unknown[]) =>
    messageRowLayout(blocks as MobileMessage["blocks"], { inGroup: false, columnWidth: 400 })
      .menuFullWidth;
  for (const status of ["pending", "answered"]) {
    for (const ask of [{ input: "secret" }, loginAsk]) {
      expect(isWideAskBlock([{ kind: "ask", ...ask, status }])).toBe(true);
      await render({ ...ask, status });
      expect((container.firstElementChild as HTMLElement).style.width).toBe("100%");
    }
  }
  expect(isWideAskBlock([{ kind: "ask" }])).toBe(false);
  expect(isWideAskBlock([{ kind: "ask", input: "secret", approvalEffectId: "approval" }])).toBe(
    false,
  );
  await render({});
  expect((container.firstElementChild as HTMLElement).style.width).toBe("315px");

  // Inside a thread narrowed by a right-side rail or split pane, thread-sized cards match the column.
  await act(async () =>
    root.render(
      <ThreadColumnLayoutContext.Provider
        value={{ columnWidth: 382, insets: { left: 0, right: 84 } }}
      >
        <AskBlock
          ask={{ kind: "ask", text: longTitle, status: "pending" } as Ask}
          messageId="message-1"
          userId="user-1"
          canAnswer
          canDismiss
          onAnswer={async () => undefined}
          onDismiss={async () => undefined}
          actionProps={{}}
        />
      </ThreadColumnLayoutContext.Provider>,
    ),
  );
  expect((container.firstElementChild as HTMLElement).style.width).toBe("307px");
});

it("uses the full column for wide asks and reserves only the visible avatar gutter", () => {
  const blocks = {
    wide: [{ kind: "ask", text: "Secret", input: "secret", status: "pending" }],
    regular: [{ kind: "text", text: "Hello" }],
    appConnect: [
      {
        kind: "app_connect",
        provider: "example",
        name: "Example",
        description: "",
        logo: null,
        status: "pending",
      },
    ],
    mcpApproval: [{ kind: "mcp_approval", serverId: "server-1", name: "Example" }],
    page: [{ kind: "page", pageId: "page-1", version: 1, title: "Plan" }],
    options: [
      {
        kind: "ask",
        text: "Which one?",
        status: "pending",
        actions: [{ id: "choice-1", label: "A longer option than the question" }],
      },
    ],
  };
  const measure = (kind: keyof typeof blocks, avatar: boolean, inGroup: boolean) =>
    messageRowLayout(blocks[kind] as MobileMessage["blocks"], {
      activityBotId: avatar ? "bot-1" : undefined,
      inGroup,
      columnWidth: 400,
    });
  for (const [avatar, inGroup, gutter] of [
    [false, false, 0],
    [true, false, 36],
    [true, true, 28],
  ] as const) {
    const wide = measure("wide", avatar, inGroup);
    expect(wide.width).toBe("100%");
    expect(wide.maxWidth).toBe("100%");
    expect(wide.menuMaxWidth).toBe(400 - 40 - gutter);
    const regular = measure("regular", avatar, inGroup);
    expect(regular.width).toBeUndefined();
    expect(regular.maxWidth).toBe(avatar ? undefined : "90%");
    expect(regular.menuMaxWidth).toBe(avatar ? 360 - gutter : 324);
  }
  for (const kind of ["appConnect", "mcpApproval", "options", "page"] as const) {
    const card = measure(kind, false, false);
    expect(card.width).toBe("90%");
    expect(card.maxWidth).toBe("90%");
    expect(card.menuMaxWidth).toBe(324);
    expect(card.menuFullWidth).toBe(true);
  }
});

it("keeps inline instruction edits sized to their content", () => {
  const layout = messageRowLayout(
    [
      {
        kind: "ask",
        text: "Update instructions?",
        status: "pending",
        approvalEffectId: "approval-1",
        actions: [
          { id: "allow", label: "Apply" },
          { id: "deny", label: "Dismiss" },
        ],
        instructionUpdate: { botId: "bot-1", before: "", after: "Be brief", reason: "" },
      },
    ],
    { inGroup: false, columnWidth: 400 },
  );
  expect(layout.menuFullWidth).toBe(false);
  expect(layout.width).toBeUndefined();
});

it.each([false, true])(
  "sizes pending approvals for stacked actions (always option: %s)",
  (always) => {
    const actions = [
      { id: "allow", label: "Allow" },
      ...(always ? [{ id: "always", label: "Always allow this tool" }] : []),
      { id: "deny", label: "Deny" },
    ];
    const ask = { kind: "ask" as const, text: "Allow?", approvalEffectId: "approval-1", actions };
    const column = { inGroup: false, columnWidth: 400 };
    expect(messageRowLayout([{ ...ask, status: "pending" }], column)).toMatchObject({
      width: "90%",
      menuFullWidth: true,
      menuMaxWidth: 324,
    });
    expect(
      messageRowLayout([{ ...ask, status: "answered", answer: "deny" }], column).menuFullWidth,
    ).toBe(false);
  },
);

it.each([
  [
    "login",
    { name: "example_login", origin: "https://login.example.test", auth: { type: "login" } },
  ],
  ["API", { name: "example_api", origin: "https://api.example.test", auth: { type: "bearer" } }],
])(
  "shows a %s credential card read-only to anyone but the run's user",
  async (_name, credential) => {
    const render = (canDismiss: boolean) =>
      act(async () =>
        root.render(
          <AskBlock
            messageId="message-1"
            userId="user-1"
            ask={
              { kind: "ask", text: "Secret", input: "secret", status: "pending", credential } as Ask
            }
            canAnswer
            canDismiss={canDismiss}
            onAnswer={async () => {}}
            onDismiss={async () => {}}
            actionProps={{}}
          />,
        ),
      );

    await render(false);
    expect(container.querySelector("input")).toBeNull();
    expect(container.querySelectorAll("button")).toHaveLength(0);
    expect(container.textContent).toContain("Secret");
    expect(container.textContent).not.toContain("Waiting for this bot’s response.");

    await render(true);
    expect(container.querySelectorAll("button").length).toBeGreaterThan(0);
  },
);

it("stacks option rows and approvals in a non-wrapping full-width column", async () => {
  const actions = [
    { id: "choice-1", label: "Plan a trip" },
    { id: "choice-2", label: "Write something" },
  ];
  for (const approval of [false, true]) {
    await act(async () =>
      root.render(
        <AskActions actions={actions} approval={approval} onAnswer={async () => undefined} />,
      ),
    );
    const buttons = [...container.querySelectorAll("button")];
    const row = buttons[0]!.parentElement!;
    expect(buttons.map((b) => b.getAttribute(approval ? "data-fill" : "data-row"))).toEqual(
      approval ? ["true", "true"] : ["true", "true", "true"],
    );
    expect(row.style.flexDirection).toBe("column");
    expect(row.style.flexWrap).toBe("nowrap");
  }
});

it.each([undefined, "pending", "answered"] as const)(
  "widens option questions, answered ones included (status: %s)",
  (status) => {
    const layout = messageRowLayout(
      [
        {
          kind: "ask",
          text: "Which one?",
          status,
          actions: [{ id: "choice-1", label: "Plan a trip" }],
        },
      ],
      { inGroup: false, columnWidth: 400 },
    );
    expect(layout.width).toBe("90%");
    expect(layout.menuFullWidth).toBe(true);
  },
);

it("submits each approval choice with Allow once as the only primary action", async () => {
  const onAnswer = vi.fn(async (_answer: CardAnswer["answer"]) => undefined);
  await act(async () =>
    root.render(
      <AskActions
        approval
        actions={[
          { id: "allow", label: "Allow once" },
          { id: "always", label: "Always allow" },
          { id: "deny", label: "Deny" },
        ]}
        onAnswer={onAnswer}
      />,
    ),
  );
  const actions = [...container.querySelectorAll("button")];
  for (const action of actions) await act(async () => action.click());
  expect(onAnswer.mock.calls).toEqual([["allow"], ["always"], ["deny"]]);
  expect(actions.map((button) => button.getAttribute("data-prominence"))).toEqual([
    "primary",
    "secondary",
    "secondary",
  ]);
  expect(actions.map((button) => button.getAttribute("data-selected"))).toEqual([null, null, null]);
});

it("lets people toggle several answers before sending once", async () => {
  const onAnswer = vi.fn(async () => undefined);
  await act(async () =>
    root.render(
      <AskActions
        approval={false}
        multiple
        actions={[
          { id: "a", label: "First" },
          { id: "b", label: "Second" },
        ]}
        onAnswer={onAnswer}
      />,
    ),
  );
  const buttons = container.querySelectorAll("button");
  for (const index of [0, 1]) await act(async () => buttons[index]!.click());
  expect(container.querySelectorAll('[role="checkbox"][aria-checked="true"]')).toHaveLength(2);
  expect(onAnswer).not.toHaveBeenCalled();
  await act(async () => buttons[2]!.click());
  expect(buttons[3]!.disabled).toBe(true);
  await act(async () => buttons[2]!.click());
  await act(async () => buttons[3]!.click());
  expect(onAnswer.mock.calls).toEqual([[{ selectedIds: ["a", "b"] }]]);

  // A plain-string answer on a multi-select card renders without a letter badge.
  await act(async () =>
    root.render(
      <AskActions
        approval={false}
        multiple
        actions={[
          { id: "a", label: "First" },
          { id: "b", label: "Second" },
        ]}
        selectedAnswer="Custom reply"
        disabled
        onAnswer={onAnswer}
      />,
    ),
  );
  expect(container.textContent).toBe("Custom reply");
});

it("only marks question options selected after an answer exists, and keeps just the chosen one", async () => {
  const actions = [
    { id: "first", label: "First" },
    { id: "second", label: "Second" },
  ];
  for (const selectedAnswer of [undefined, "first"]) {
    await act(async () =>
      root.render(
        <AskActions
          approval={false}
          actions={actions}
          selectedAnswer={selectedAnswer}
          onAnswer={async () => undefined}
        />,
      ),
    );
    expect(
      [...container.querySelectorAll("button")].map((button) =>
        button.getAttribute("data-selected"),
      ),
    ).toEqual(selectedAnswer ? ["true"] : [null, null, null]);
  }
});
