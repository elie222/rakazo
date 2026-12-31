// @vitest-environment ctrl-dom

import type { MessageBlock } from "@rakazo/contracts";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.hoisted(() => vi.fn());
const alert = vi.hoisted(() => vi.fn());

vi.mock("react-native", async () => {
  const { createElement } = await import("react");

  function MockView(props: { children?: ReactNode; testID?: string }) {
    return createElement("div", { "data-testid": props.testID }, props.children);
  }

  function MockText(props: { children?: ReactNode; accessibilityRole?: string; style?: unknown }) {
    return createElement(
      "span",
      {
        role: props.accessibilityRole,
        "data-style": JSON.stringify(Object.assign({}, ...[props.style].flat())),
      },
      props.children,
    );
  }

  function MockPressable(props: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityState?: { disabled?: boolean; selected?: boolean };
    testID?: string;
  }) {
    const disabled = Boolean(props.disabled || props.accessibilityState?.disabled);
    return createElement(
      "button",
      {
        type: "button",
        disabled,
        "aria-label": props.accessibilityLabel,
        "aria-selected": props.accessibilityState?.selected ? "true" : "false",
        "data-testid": props.testID,
        onClick: () => {
          if (!disabled) props.onPress?.();
        },
      },
      props.children,
    );
  }

  return {
    Alert: { alert },
    Pressable: MockPressable,
    StyleSheet: { create: <T,>(styles: T) => styles },
    Text: MockText,
    View: MockView,
    useWindowDimensions: () => ({ width: 393, height: 852, scale: 1, fontScale: 1 }),
  };
});

vi.mock("../../lib/api/api", () => ({
  rpc,
  currentApiBase: () => "http://api.test",
  selectedSpaceId: () => "space-1",
  captureApiRequestContext: async () => ({
    apiBase: "http://api.test",
    sessionGeneration: 1,
    headers: { "x-rakazo-space-id": "space-1" },
  }),
}));
vi.mock("../../lib/api/session", () => ({ currentSessionGeneration: () => 1 }));

/** Sent through the save, pinned to the server, session and Space of the tap. */
const pinned = { requestContext: expect.objectContaining({ apiBase: "http://api.test" }) };

vi.mock("../native/glass-icon-button", async () => {
  const { Pressable } = await import("react-native");
  return { GlassIconButton: Pressable };
});

vi.mock("../../lib/native/native", () => ({
  native: { fill: "fill", fillPressed: "fill-pressed" },
  useMobileTokens: () => ({
    background: "background",
    border: "border",
    card: "card",
    foreground: "foreground",
    mutedForeground: "muted",
  }),
}));

vi.mock("../native/native-symbol", () => ({
  NativeSymbol: () => null,
}));

import { ChoiceCard } from "./ChoiceCard";

type ChoiceBlock = Extract<MessageBlock, { kind: "choice" }>;

const choice: ChoiceBlock = {
  kind: "choice",
  question: "What do you want me on first?",
  options: [
    { id: "day", letter: "A", label: "Day-to-day work" },
    { id: "inbox", letter: "B", label: "Inbox & email" },
  ],
};

function button(container: HTMLElement, label: string) {
  const element = container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  if (!element) throw new Error(`missing button ${label}`);
  return element;
}

describe("ChoiceCard", () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(() => {
    rpc.mockReset();
    alert.mockReset();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    container?.remove();
    root = undefined;
    container = undefined;
  });

  function render(block: ChoiceBlock = choice, onDismissed?: () => void, onDone?: () => void) {
    if (!container) {
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
    }
    act(() => {
      root?.render(
        <ChoiceCard botId="bot-1" block={block} onDismissed={onDismissed} onDone={onDone} />,
      );
    });
    return container;
  }

  it("sets the question as a card title and the subtitle as card text", () => {
    const view = render({ ...choice, subtitle: "Pick one to start." });
    const style = (selector: string) =>
      JSON.parse(view.querySelector<HTMLElement>(selector)?.dataset.style ?? "{}");

    expect(style('[role="header"]')).toMatchObject({
      fontSize: 17,
      lineHeight: 22,
      fontWeight: "500",
    });
    const subtitle = [...view.querySelectorAll<HTMLElement>("span")].find(
      (span) => span.textContent === "Pick one to start.",
    );
    expect(JSON.parse(subtitle?.dataset.style ?? "{}")).toMatchObject({
      fontSize: 15,
      lineHeight: 19,
    });
  });

  it("chooses through onboarding/choose and keeps only that option", async () => {
    rpc.mockResolvedValue({});
    const onDismissed = vi.fn();
    const onDone = vi.fn();
    const view = render(choice, onDismissed, onDone);

    await act(async () => {
      button(view, "Inbox & email").click();
      await Promise.resolve();
    });

    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith(
      "onboarding/choose",
      { botId: "bot-1", optionId: "inbox" },
      pinned,
    );
    expect(view.textContent).toContain("Inbox & email");
    expect(view.textContent).not.toContain("Day-to-day work");
    expect(button(view, "Inbox & email").disabled).toBe(true);
    expect(button(view, "Inbox & email").getAttribute("aria-selected")).toBe("true");
    expect(view.querySelector("[data-testid='choice-card-dismiss']")).toBeNull();
    // An answer finishes the card for its owner, without hiding it as a dismissal does.
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDismissed).not.toHaveBeenCalled();
  });

  it("dismisses through onboarding/dismissFocus and hides the card", async () => {
    rpc.mockResolvedValue({});
    const onDismissed = vi.fn();
    const onDone = vi.fn();
    const view = render(choice, onDismissed, onDone);

    await act(async () => {
      button(view, "Dismiss").click();
      await Promise.resolve();
    });

    expect(rpc).toHaveBeenCalledWith("onboarding/dismissFocus", { botId: "bot-1" }, pinned);
    expect(onDismissed).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(view.querySelector("[data-testid='choice-card']")).toBeNull();
  });

  it("disables every control while a request is in flight", async () => {
    let release!: Deferred<unknown>;
    rpc.mockImplementation(() => {
      release = deferred<unknown>();
      return release.promise;
    });
    const view = render();

    await act(async () => {
      button(view, "Day-to-day work").click();
      button(view, "Inbox & email").click();
    });

    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith(
      "onboarding/choose",
      { botId: "bot-1", optionId: "day" },
      pinned,
    );
    expect(button(view, "Day-to-day work").disabled).toBe(true);
    expect(button(view, "Inbox & email").disabled).toBe(true);
    expect(button(view, "Dismiss").disabled).toBe(true);
    expect(view.textContent).toContain("Inbox & email");

    button(view, "Inbox & email").click();
    expect(rpc).toHaveBeenCalledTimes(1);

    await act(async () => {
      release.resolve({});
      await Promise.resolve();
    });

    expect(view.textContent).toContain("Day-to-day work");
    expect(view.textContent).not.toContain("Inbox & email");
  });

  it("reports a failed request and leaves the card unanswered", async () => {
    rpc.mockRejectedValueOnce(new Error("Network down"));
    const view = render();

    await act(async () => {
      button(view, "Inbox & email").click();
      await Promise.resolve();
    });

    expect(alert).toHaveBeenCalledWith("Could not complete action", "Network down");
    expect(button(view, "Day-to-day work").disabled).toBe(false);
    expect(button(view, "Inbox & email").disabled).toBe(false);
    expect(view.querySelector("[data-testid='choice-card-dismiss']")).not.toBeNull();

    rpc.mockResolvedValueOnce({});
    await act(async () => {
      button(view, "Inbox & email").click();
      await Promise.resolve();
    });

    expect(rpc).toHaveBeenLastCalledWith(
      "onboarding/choose",
      { botId: "bot-1", optionId: "inbox" },
      pinned,
    );
    expect(view.textContent).not.toContain("Day-to-day work");
  });

  it("lets a later server answer replace the option chosen locally", async () => {
    rpc.mockResolvedValue({});
    const view = render();

    await act(async () => {
      button(view, "Day-to-day work").click();
      await Promise.resolve();
    });
    expect(view.textContent).not.toContain("Inbox & email");

    render({ ...choice, answerId: "inbox" });

    expect(view.textContent).toContain("Inbox & email");
    expect(view.textContent).not.toContain("Day-to-day work");
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});
