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

import { Toaster } from "@rakazo/ui-web";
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
    const input = container.querySelector<HTMLInputElement>("input[aria-label='Your answer']")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const enter = (init: KeyboardEventInit = {}) =>
  act(async () => {
    container
      .querySelector("input[aria-label='Your answer']")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...init }));
  });

it("goes through the questions and sends every answer together", async () => {
  const onAnswer = vi.fn(async () => undefined);
  await render(onAnswer);
  expect(control("Next").disabled).toBe(true);
  await click("Seoul");
  await click("Next");
  expect(container.textContent).toContain("2 of 3");
  await click("Monday");
  await click("Something else");
  await type("Friday");
  await click("Next");
  await click("Back");
  expect(container.textContent).toContain("Which days?");
  await click("Next");
  await click("Skip");
  expect(onAnswer).not.toHaveBeenCalled();
  await click("Send");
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

it("restores the step and answers after leaving the chat, for that card only", async () => {
  await render();
  await click("Skip");
  await click("Something else");
  await type("Weekends");
  await reopen();
  expect(container.textContent).toContain("2 of 3");
  expect(container.querySelector<HTMLInputElement>("input[aria-label='Your answer']")!.value).toBe(
    "Weekends",
  );
  await reopen(undefined, block, true, "message-2");
  expect(container.textContent).toContain("1 of 3");
  // Answered elsewhere: the saved answers go with it.
  await reopen(undefined, { ...block, status: "answered", answer: "Seoul" });
  await reopen();
  expect(container.textContent).toContain("1 of 3");
});

it("keeps an input method's Enter in the field", async () => {
  await render();
  await click("Something else");
  await type("ソウル");
  await enter({ isComposing: true });
  expect(container.textContent).toContain("1 of 3");
  await enter();
  expect(container.textContent).toContain("2 of 3");
});

it("sends once and keeps every answer when sending fails", async () => {
  const sending = deferred<void>();
  const onAnswer = vi.fn(() => sending.promise);
  const toasts = document.createElement("div");
  const toastRoot = createRoot(toasts);
  await act(async () => toastRoot.render(<Toaster />));
  await render(onAnswer);
  await click("Berlin");
  await click("Next");
  await click("Skip");
  await click("Quiet");
  await click("Send");
  await act(async () => control("Sending…").click());
  expect(onAnswer).toHaveBeenCalledOnce();
  await act(async () => sending.reject(new Error("offline")));
  await vi.waitFor(() => expect(toasts.textContent).toContain("offline"));
  await act(async () => toastRoot.unmount());
  await reopen(onAnswer);
  expect(control("Quiet").getAttribute("aria-pressed")).toBe("true");
  expect(control("Send").disabled).toBe(false);
});

it("shows the questions without controls once the card cannot be answered", async () => {
  await render(undefined, block, false);
  expect(container.querySelector("button")).toBeNull();
  expect(container.textContent).toContain("No longer active");
});
