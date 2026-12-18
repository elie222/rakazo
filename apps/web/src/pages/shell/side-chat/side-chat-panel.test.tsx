// @vitest-environment jsdom

import type { Bot } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { createSpaceRpc } from "../../../lib/query/rpc";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/ui-web", () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
  Spinner: () => <span>Answering</span>,
  Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
  toast: { error: toastError },
}));
vi.mock("@rakazo/chat-ui/web", async () => {
  const { createContext, useContext } = await import("react");
  const RemoteImagesContext = createContext(false);
  return {
    RemoteImagesContext,
    ChatMarkdown: ({ children }: { children: ReactNode }) => (
      <p data-remote-images={String(useContext(RemoteImagesContext))}>{children}</p>
    ),
  };
});

import { RemoteImagesContext } from "@rakazo/chat-ui/web";
import { SideChatPanel } from "./side-chat-panel";
import { seedSideChat } from "./side-chat-seed";

const sideQuestion = vi.fn();
const rpc = { threads: { sideQuestion } } as unknown as ReturnType<typeof createSpaceRpc>;
const bot = { id: "bot-fixture", name: "Ada" } as Bot;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  sideQuestion.mockReset();
  toastError.mockReset();
  vi.unstubAllGlobals();
});

async function mount() {
  await act(async () => root.render(<SideChatPanel rpc={rpc} bot={bot} onClose={() => {}} />));
  await act(flush);
}

async function ask(text: string) {
  const field = container.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    container.querySelector("form")!.requestSubmit();
  });
  await act(flush);
}

it("asks a /btw question from the composer, then sends earlier turns with a follow-up", async () => {
  sideQuestion.mockResolvedValueOnce({ answer: "Service level agreement." });
  seedSideChat(bot.id, "What is an SLA?");
  await mount();
  expect(sideQuestion).toHaveBeenLastCalledWith({
    botId: bot.id,
    question: "What is an SLA?",
    turns: [],
  });
  expect(container.textContent).toContain("Service level agreement.");

  sideQuestion.mockResolvedValueOnce({ answer: "Usually yearly." });
  await ask("How often is it reviewed?");
  expect(sideQuestion).toHaveBeenLastCalledWith({
    botId: bot.id,
    question: "How often is it reviewed?",
    turns: [{ question: "What is an SLA?", answer: "Service level agreement." }],
  });
  expect(container.textContent).toContain("Usually yearly.");
});

it("does not load remote images in answers, even when the user allows them", async () => {
  sideQuestion.mockResolvedValueOnce({ answer: "![chart](https://images.example/chart.png)" });
  seedSideChat(bot.id, "Show a chart");
  await act(async () =>
    root.render(
      <RemoteImagesContext.Provider value={true}>
        <SideChatPanel rpc={rpc} bot={bot} onClose={() => {}} />
      </RemoteImagesContext.Provider>,
    ),
  );
  await act(flush);
  expect(container.querySelector("[data-remote-images]")?.getAttribute("data-remote-images")).toBe(
    "false",
  );
});

it("puts a failed question back in the field", async () => {
  await mount();
  sideQuestion.mockRejectedValueOnce(new Error("offline"));
  await ask("Still there?");
  expect(toastError).toHaveBeenCalledOnce();
  expect(container.querySelector("textarea")!.value).toBe("Still there?");
  expect(container.querySelector("li")).toBeNull();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function type(text: string) {
  const field = container.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("asks a /btw question that arrives while an answer is loading, after that answer", async () => {
  const first = deferred<{ answer: string }>();
  sideQuestion.mockReturnValueOnce(first.promise);
  await mount();
  await ask("First?");

  seedSideChat(bot.id, "Second?");
  await act(flush);
  expect(sideQuestion).toHaveBeenCalledTimes(1);

  sideQuestion.mockResolvedValueOnce({ answer: "Two." });
  await act(async () => first.resolve({ answer: "One." }));
  await act(flush);
  expect(sideQuestion).toHaveBeenLastCalledWith({
    botId: bot.id,
    question: "Second?",
    turns: [{ question: "First?", answer: "One." }],
  });
  expect(container.textContent).toContain("Two.");
});

it("keeps text typed while a failed question was loading", async () => {
  const pending = deferred<{ answer: string }>();
  sideQuestion.mockReturnValueOnce(pending.promise);
  await mount();
  await ask("Still there?");
  await type("Next question");

  await act(async () => pending.reject(new Error("offline")));
  await act(flush);
  expect(toastError).toHaveBeenCalledOnce();
  expect(container.querySelector("textarea")!.value).toBe("Next question");
});

it("keeps text typed in the panel when a waiting /btw question starts", async () => {
  const first = deferred<{ answer: string }>();
  sideQuestion.mockReturnValueOnce(first.promise);
  await mount();
  await ask("First?");
  seedSideChat(bot.id, "Second?");
  await type("Draft in progress");

  sideQuestion.mockResolvedValueOnce({ answer: "Two." });
  await act(async () => first.resolve({ answer: "One." }));
  await act(flush);
  expect(sideQuestion).toHaveBeenLastCalledWith(expect.objectContaining({ question: "Second?" }));
  expect(container.querySelector("textarea")!.value).toBe("Draft in progress");
});
