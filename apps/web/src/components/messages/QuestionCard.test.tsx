// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import type { CardAnswer } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@rakazo/chat-ui/web", () => ({
  ChatMarkdown: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

import type { AskBlock } from "./AskCard";
import { AskCard } from "./AskCard";

const block: AskBlock = {
  kind: "ask",
  text: "1. Which city?\n2. Which days?\n3. Which hotel?",
  status: "pending",
  questions: [
    {
      text: "Which city?",
      options: [
        { id: "choice-1", label: "Berlin" },
        { id: "choice-2", label: "Seoul" },
      ],
    },
    {
      text: "Which days?",
      multiple: true,
      options: [
        { id: "choice-3", label: "Monday" },
        { id: "choice-4", label: "Tuesday" },
      ],
    },
    {
      text: "Which hotel?",
      options: [
        { id: "choice-5", label: "Central" },
        { id: "choice-6", label: "Quiet" },
      ],
    },
  ],
};

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  i18n.load("en", {});
  i18n.activate("en");
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = (
  onAnswer: (answer: CardAnswer["answer"]) => Promise<void> = async () => undefined,
  shown: AskBlock = block,
  canAnswer = true,
  messageId = "message-1",
) =>
  act(async () =>
    root.render(
      <AskCard
        key={messageId}
        messageId={messageId}
        block={shown}
        canAnswer={canAnswer}
        canDismiss={false}
        onAnswer={onAnswer}
        onDismiss={async () => undefined}
      />,
    ),
  );
const reopen = async (...args: Parameters<typeof render>) => {
  await act(async () => root.unmount());
  root = createRoot(container);
  await render(...args);
};
const control = (name: string) =>
  [...container.querySelectorAll<HTMLElement>("button, [role=checkbox]")].find(
    (item) =>
      (item.getAttribute("aria-label") ?? item.textContent?.replace(/^[A-E](?=[A-Z])/, "")) ===
      name,
  )! as HTMLButtonElement;
const click = (name: string) => act(async () => control(name).click());
async function type(value: string) {
  await act(async () => {
    const input = container.querySelector("input:not([type=checkbox])")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const typedText = () =>
  container.querySelector<HTMLInputElement>("input:not([type=checkbox])")!.value;
const enter = (init: KeyboardEventInit = {}) =>
  act(async () => {
    container
      .querySelector("input:not([type=checkbox])")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...init }));
  });

it("selects first, goes on with Next, and sends every answer with Send", async () => {
  const onAnswer = vi.fn(async () => undefined);
  await render(onAnswer);
  expect(control("Next").disabled).toBe(true);
  await click("Berlin");
  await click("Seoul");
  expect(container.textContent).toContain("Which city?");
  await click("Next");
  expect(container.textContent).not.toContain("Which city?");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Which days?");
  await click("Monday");
  await click("Something else");
  await type("Friday");
  await click("Next");
  await click("Quiet");
  expect(onAnswer).not.toHaveBeenCalled();
  await click("Send");
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({
    answers: [
      { selectedIds: ["choice-2"] },
      { selectedIds: ["choice-3"], otherAnswer: "Friday" },
      { selectedIds: ["choice-6"] },
    ],
  });
  await reopen();
  expect(container.textContent).toContain("Which city?");
});

it("sends the card with Skip on the last question, whatever is ticked there", async () => {
  const onAnswer = vi.fn(async () => undefined);
  await render(onAnswer);
  await click("Seoul");
  await click("Next");
  await click("Skip");
  await click("Quiet");
  await click("Skip");
  const answers = [{ selectedIds: ["choice-2"] }, { selectedIds: [] }, { selectedIds: [] }];
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ answers });
  const answer = "1. Seoul\n2. Skipped\n3. Skipped";
  await render(onAnswer, { ...block, status: "answered", answers, answer });
  expect(container.querySelector("button")).toBeNull();
  expect(container.textContent).toBe(`${block.text}${answer}`);
});

it.each(["Monday", "Next"])(
  "never sends the card with a double click on %s in the question before the last",
  async (name) => {
    const onAnswer = vi.fn(async () => undefined);
    await render(onAnswer);
    await click("Seoul");
    await click("Next");
    if (name === "Next") await click("Tuesday");
    await click(name);
    // The second click lands on whatever took the place of the first, here the last question's
    // control of the same kind.
    await click(name === "Next" ? "Send" : name);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(container.textContent).toContain(name === "Monday" ? "Which days?" : "Which hotel?");
  },
);

it("shows the earlier answer after Back, and Next takes what is on screen", async () => {
  const onAnswer = vi.fn(async () => undefined);
  await render(onAnswer);
  await click("Something else");
  await type("Rome");
  await click("Next");
  await click("Back");
  expect(typedText()).toBe("Rome");
  await type("");
  expect(control("Next").disabled).toBe(true);
  await type("Paris");
  await click("Next");
  await click("Back");
  expect(typedText()).toBe("Paris");
  await click("Berlin");
  expect(container.querySelector("input")).toBeNull();
  await click("Something else");
  expect(typedText()).toBe("");
  expect(control("Berlin").getAttribute("aria-pressed")).toBe("false");
  await click("Berlin");
  await click("Next");
  await click("Tuesday");
  await click("Next");
  await click("Quiet");
  await click("Send");
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({
    answers: [
      { selectedIds: ["choice-1"] },
      { selectedIds: ["choice-4"] },
      { selectedIds: ["choice-6"] },
    ],
  });
});

it("restores the step and given answers after leaving the chat, for that card only", async () => {
  await render();
  await click("Seoul");
  await click("Next");
  await reopen();
  expect(container.textContent).toContain("Which days?");
  await click("Back");
  expect(control("Seoul").getAttribute("aria-pressed")).toBe("true");
  await reopen(undefined, block, true, "message-2");
  expect(container.textContent).toContain("Which city?");
  expect(control("Seoul").getAttribute("aria-pressed")).toBe("false");
  // Answered elsewhere: the saved answers go with it.
  await reopen(undefined, { ...block, status: "answered", answer: "Seoul" });
  await reopen();
  expect(control("Seoul").getAttribute("aria-pressed")).toBe("false");
});

it("forgets the given answers once the bot is stopped", async () => {
  await render();
  await click("Seoul");
  await click("Next");
  expect(localStorage).toHaveLength(1);
  await render(undefined, block, false);
  expect(localStorage).toHaveLength(0);
});

it("keeps an input method's Enter in the field", async () => {
  await render();
  await click("Something else");
  await type("ソウル");
  await enter({ isComposing: true });
  expect(container.textContent).toContain("Which city?");
  await enter();
  expect(container.textContent).toContain("Which days?");
});

it("sends once and keeps every answer when sending fails", async () => {
  const sending = deferred<void>();
  const onAnswer = vi.fn(() => sending.promise);
  await render(onAnswer);
  await click("Berlin");
  await click("Next");
  await click("Skip");
  await click("Quiet");
  await click("Send");
  await act(async () => control("Sending…").click());
  expect(onAnswer).toHaveBeenCalledOnce();
  await act(async () => sending.reject(new Error("offline")));
  expect(container.querySelector("[role=alert]")!.textContent).toContain("offline");
  const again = vi.fn(async () => undefined);
  await render(again);
  await click("Back");
  await click("Skip");
  await reopen(again);
  expect(control("Quiet").getAttribute("aria-pressed")).toBe("true");
  await click("Send");
  expect(again).toHaveBeenCalledExactlyOnceWith({
    answers: [{ selectedIds: ["choice-1"] }, { selectedIds: [] }, { selectedIds: ["choice-6"] }],
  });
});

it("shows the questions without controls once the card is closed", async () => {
  await render(undefined, block, false);
  expect(container.querySelector("button")).toBeNull();
  expect(container.textContent).toBe(
    "1. Which city?\n2. Which days?\n3. Which hotel?No longer active",
  );
});
