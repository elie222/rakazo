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
  vi.useFakeTimers({ toFake: ["performance"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const render = (
  onAnswer: (answer: CardAnswer["answer"]) => Promise<void> = async () => undefined,
  shown: AskBlock = block,
  canAnswer = true,
  messageId = "message-1",
  closed = !canAnswer,
) =>
  act(async () =>
    root.render(
      <AskCard
        key={messageId}
        draftKey={`ask:bot:bot-1:${messageId}`}
        block={shown}
        canAnswer={canAnswer}
        closed={closed}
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
const quickClick = (name: string) => act(async () => control(name).click());
const click = async (name: string) => {
  await quickClick(name);
  vi.advanceTimersByTime(300);
};
/** Two clicks on one spot: the second lands on whatever is there by then. */
const doubleClick = async (name: string, then: string) => {
  await quickClick(name);
  await click(then);
};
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
  expect(container.textContent).toContain("1 of 3");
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

it("keeps the last question open after Skip and leaves sending to Send", async () => {
  const onAnswer = vi.fn(async () => undefined);
  await render(onAnswer);
  await click("Seoul");
  await click("Next");
  await click("Skip");
  await click("Quiet");
  await click("Skip");
  expect(onAnswer).not.toHaveBeenCalled();
  expect(control("Quiet").getAttribute("aria-pressed")).toBe("false");
  expect(control("Skipped").disabled).toBe(true);
  // Going on with the question takes the skip back, also while nothing is typed yet.
  await click("Something else");
  expect(control("Skip").disabled).toBe(false);
  expect(control("Send").disabled).toBe(true);
  await click("Skip");
  await click("Send");
  const answers = [{ selectedIds: ["choice-2"] }, { selectedIds: [] }, { selectedIds: [] }];
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ answers });
  expect(container.querySelector("button")).toBeNull();
  expect(container.textContent).toBe("Which city?SeoulWhich days?SkippedWhich hotel?Skipped");
});

it("lists each question with its answer once answered", async () => {
  const answers = [
    { selectedIds: ["choice-2"] },
    { selectedIds: ["choice-3"], otherAnswer: "Friday" },
    { selectedIds: [] },
  ];
  const answer = "1. Seoul\n2. Monday, Friday\n3. Skipped";
  await render(undefined, { ...block, status: "answered", detail: "For May", answers, answer });
  expect(container.textContent).toBe(
    "Which city?SeoulWhich days?Monday, FridayWhich hotel?SkippedFor May",
  );
  const typed = "Seoul, any day";
  await render(undefined, { ...block, status: "answered", answer: typed });
  expect(container.textContent).toBe(`${block.text}${typed}`);
});

it.each(["Next", "Skip"])("ignores the second click of a double click on %s", async (name) => {
  const onAnswer = vi.fn(async () => undefined);
  await render(onAnswer);
  await click("Skip");
  await click("Tuesday");
  await click("Next");
  await click("Quiet");
  await click("Back");
  await click("Back");
  await click("Seoul");
  await doubleClick(name, name);
  expect(container.textContent).toContain("2 of 3");
  await click("Back");
  await click("Seoul");
  await doubleClick(name, "Monday");
  expect(control("Monday").getAttribute("aria-checked")).toBe("false");
  // The last question is answered already, so the second click would land on an open Send.
  await doubleClick("Next", "Send");
  expect(onAnswer).not.toHaveBeenCalled();
  await click("Send");
  expect(onAnswer).toHaveBeenCalledOnce();
});

it("counts every click on a tick, and Send right after Skip on the last question", async () => {
  const onAnswer = vi.fn(async () => undefined);
  await render(onAnswer);
  await click("Skip");
  await quickClick("Monday");
  await quickClick("Monday");
  await quickClick("Tuesday");
  expect(control("Monday").getAttribute("aria-checked")).toBe("false");
  await click("Next");
  await quickClick("Skip");
  await quickClick("Send");
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({
    answers: [{ selectedIds: [] }, { selectedIds: ["choice-4"] }, { selectedIds: [] }],
  });
});

it("shows the earlier answer after Back, and Next takes what is on screen", async () => {
  const onAnswer = vi.fn(async () => undefined);
  await render(onAnswer);
  await click("Something else");
  await type("Rome");
  await click("Next");
  await quickClick("Back");
  expect(typedText()).toBe("Rome");
  await type("");
  vi.advanceTimersByTime(300);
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

it("keeps what is ticked and typed before Next, without taking the cursor back", async () => {
  await render();
  await click("Skip");
  await click("Monday");
  await click("Something else");
  await type("Weekends");
  await click("Back");
  expect(control("Skipped").disabled).toBe(true);
  await click("Next");
  expect(typedText()).toBe("Weekends");
  await reopen();
  expect(container.textContent).toContain("2 of 3");
  expect(control("Monday").getAttribute("aria-checked")).toBe("true");
  expect(typedText()).toBe("Weekends");
  expect(container.contains(document.activeElement)).toBe(false);
});

const seoul = { picked: ["choice-2"], customOpen: false, customDraft: "" };
const days = { picked: ["choice-3"], customOpen: true, customDraft: "Friday" };
const save = (draft: unknown) =>
  localStorage.setItem("rakazo.composerDraft.ask:bot:bot-1:message-1", JSON.stringify(draft));

it.each([
  ["nothing", null],
  ["the older shape", { step: 1, answers: [{ selectedIds: ["choice-2"] }] }],
  ["drafts that are no list", { step: 2, drafts: "x" }],
  ["another question's pick", { step: 1, drafts: [days, days] }],
  ["two answers to a single choice", { step: 1, drafts: [{ ...seoul, customOpen: true }] }],
  ["the same pick twice", { step: 1, drafts: [{ ...seoul, picked: ["choice-2", "choice-2"] }] }],
  ["a skip that is not true", { step: 1, drafts: [{ ...seoul, skipped: "no" }] }],
  ["a typed answer that is no text", { step: 1, drafts: [{ ...seoul, customDraft: 5 }] }],
])("starts a question empty when its saved draft holds %s", async (_, draft) => {
  save(draft);
  const onAnswer = vi.fn(async () => undefined);
  await render(onAnswer);
  expect(container.textContent).toContain("1 of 3");
  expect(control("Next").disabled).toBe(true);
  await click("Berlin");
  await click("Next");
  await click("Skip");
  await click("Skip");
  await click("Send");
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({
    answers: [{ selectedIds: ["choice-1"] }, { selectedIds: [] }, { selectedIds: [] }],
  });
});

it.each([
  ["2 of 3", { step: 2, drafts: [seoul] }],
  ["3 of 3", { step: 7, drafts: [seoul, days] }],
])("opens at %s, the first question left open", async (position, draft) => {
  save(draft);
  await render();
  expect(container.textContent).toContain(position);
});

it("keeps the given answers while the card briefly reads as closed", async () => {
  await render();
  await click("Seoul");
  await click("Next");
  await render(undefined, block, false);
  await reopen();
  expect(container.textContent).toContain("2 of 3");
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
  await click("Next");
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

it("does not call a card closed that waits for another member", async () => {
  await render(undefined, block, false, "message-1", false);
  expect(container.querySelector("button")).toBeNull();
  expect(container.textContent).toBe("1. Which city?\n2. Which days?\n3. Which hotel?");
});
