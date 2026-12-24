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

it("goes on after each answer and sends them all with the last one", async () => {
  const onAnswer = vi.fn(async () => undefined);
  await render(onAnswer);
  await click("Seoul");
  expect(container.textContent).toContain("2 of 3");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Which days?");
  expect(control("Next").disabled).toBe(true);
  await click("Monday");
  await click("Something else");
  await type("Friday");
  await click("Next");
  expect(container.textContent).toContain("3 of 3");
  expect(onAnswer).not.toHaveBeenCalled();
  await click("Skip");
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({
    answers: [
      { selectedIds: ["choice-2"] },
      { selectedIds: ["choice-3"], otherAnswer: "Friday" },
      { selectedIds: [] },
    ],
  });
  expect(container.textContent).toBe(
    "Which city?SeoulWhich days?Monday, FridayWhich hotel?Skipped",
  );
  await reopen();
  expect(container.textContent).toContain("1 of 3");
});

it("shows the earlier answer after Back, and Next keeps it", async () => {
  const onAnswer = vi.fn(async () => undefined);
  await render(onAnswer);
  await click("Something else");
  await type("Paris");
  await click("Send");
  await click("Tuesday");
  await click("Next");
  await click("Back");
  expect(control("Tuesday").getAttribute("aria-checked")).toBe("true");
  await click("Back");
  expect(typedText()).toBe("Paris");
  await type("Paris, near the river");
  await click("Next");
  await click("Next");
  await click("Back");
  await click("Back");
  expect(typedText()).toBe("Paris, near the river");
  await click("Berlin");
  await click("Back");
  expect(control("Berlin").getAttribute("aria-pressed")).toBe("true");
  await click("Next");
  await click("Next");
  await click("Quiet");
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
  await reopen();
  expect(container.textContent).toContain("2 of 3");
  await click("Back");
  expect(control("Seoul").getAttribute("aria-pressed")).toBe("true");
  await reopen(undefined, block, true, "message-2");
  expect(container.textContent).toContain("1 of 3");
  expect(control("Seoul").getAttribute("aria-pressed")).toBeNull();
  // Answered elsewhere: the saved answers go with it.
  await reopen(undefined, { ...block, status: "answered", answer: "Seoul" });
  await reopen();
  expect(control("Seoul").getAttribute("aria-pressed")).toBeNull();
});

it("sends once and keeps every answer when sending fails", async () => {
  const sending = deferred<void>();
  const onAnswer = vi.fn(() => sending.promise);
  await render(onAnswer);
  await click("Berlin");
  await click("Skip");
  await click("Quiet");
  await act(async () => control("Send").click());
  expect(onAnswer).toHaveBeenCalledOnce();
  await act(async () => sending.reject(new Error("offline")));
  expect(container.querySelector("[role=alert]")!.textContent).toContain("offline");
  const again = vi.fn(async () => undefined);
  await reopen(again);
  expect(control("Quiet").getAttribute("aria-pressed")).toBe("true");
  await click("Send");
  expect(again).toHaveBeenCalledExactlyOnceWith({
    answers: [{ selectedIds: ["choice-1"] }, { selectedIds: [] }, { selectedIds: ["choice-6"] }],
  });
});

it("shows someone who may not answer the questions, not that the card is closed", async () => {
  await render(undefined, block, false);
  expect(container.querySelector("button")).toBeNull();
  expect(container.textContent).toBe("1. Which city?\n2. Which days?\n3. Which hotel?");
});
