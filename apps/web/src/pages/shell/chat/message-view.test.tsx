// @vitest-environment jsdom
import type { ThreadMessage } from "@rakazo/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rpc } from "../../../lib/query/rpc";
import { MessageView } from "./message-view";

const skills = vi.hoisted(() => ({
  updateDraft: vi.fn(async () => ({})),
  save: vi.fn(async () => ({})),
  testRun: vi.fn(async () => ({ runId: "run" })),
}));
vi.mock("../../../lib/query/rpc", () => ({ rpc: { skills, artifacts: { get: vi.fn() } } }));

vi.mock("@lingui/core/macro", () => ({
  plural: (count: number, forms: { one: string; other: string }) =>
    (count === 1 ? forms.one : forms.other).replace("#", String(count)),
}));

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw(strings, ...values),
  }),
}));

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

type PeerBot = ComponentProps<typeof MessageView>["peerBot"];
const missingBot: PeerBot = () => undefined;
const existingBot: PeerBot = () => ({ color: "orange" });

const planner = (status: "created" | "archived" | "deleted" = "created") => ({
  kind: "child_bot" as const,
  botId: "child",
  name: "Planner",
  status,
});

function renderView(
  role: ThreadMessage["role"],
  blocks: ThreadMessage["blocks"],
  props: Partial<ComponentProps<typeof MessageView>> = {},
) {
  const message: ThreadMessage = {
    id: "message",
    threadId: "thread",
    seq: 1,
    role,
    createdAt: new Date().toISOString(),
    blocks,
  };
  act(() =>
    root.render(
      <MessageView
        rpc={rpc}
        artifactTarget={{ botId: "parent" }}
        canAnswer={false}
        canDismiss={false}
        message={message}
        onAnswer={vi.fn()}
        onOpenBot={vi.fn()}
        onOpenPeerMessages={vi.fn()}
        peerBot={existingBot}
        onRefresh={vi.fn()}
        onBotChanged={vi.fn()}
        onAddRoutine={vi.fn()}
        voiceReady={false}
        speaking={false}
        callHoldsSpeaker={false}
        onSpeak={vi.fn()}
        onOpenComputer={vi.fn()}
        onReleaseComputer={vi.fn()}
        showToolActivity={false}
        onReply={vi.fn()}
        onMarkUnread={vi.fn()}
        onReact={vi.fn()}
        {...props}
      />,
    ),
  );
}

function renderMessage(
  blocks: ThreadMessage["blocks"],
  peerBot: PeerBot,
  mentions?: ReturnType<typeof planner>[],
) {
  const onOpenBot = vi.fn();
  renderView("bot", blocks, { mentions, onOpenBot, peerBot });
  const mention = container.querySelector<HTMLElement>('[data-testid="bot-mention"]')!;
  act(() => mention.click());
  return { mention, onOpenBot };
}

it("keeps a received peer marker off the user's side while user replies align to the end", () => {
  renderView("user", [
    { kind: "bot_message_received", fromBotId: "peer", fromBotName: "Atlas", text: "Done." },
  ]);
  const chip = container.querySelector('[data-testid="peer-receipt-chip"]');
  expect(chip?.textContent).toBe("Message from Atlas");
  expect(chip?.closest(".items-end")).toBeNull();

  renderView("user", [{ kind: "text", text: "Thanks." }]);
  expect(container.querySelector(".items-end")?.textContent).toContain("Thanks.");
});

it("names a new bot inline in the reply, in its color", () => {
  const { mention, onOpenBot } = renderMessage(
    [{ kind: "text", text: "Planner is ready." }],
    existingBot,
    [planner()],
  );
  const bubble = container.querySelector('[data-testid="message-bot-bubble"]');
  expect(bubble?.contains(mention)).toBe(true);
  expect(bubble?.textContent).toBe("Planner is ready.");
  expect(mention.tagName).toBe("BUTTON");
  expect(mention.querySelector("span[dir]")?.getAttribute("style")).toContain("color");
  expect(onOpenBot).toHaveBeenCalledWith("child");
});

it("puts the bot first when the reply does not name it", () => {
  renderMessage([{ kind: "text", text: "Ready when you are." }], existingBot, [planner()]);
  expect(container.querySelector('[data-testid="message-bot-bubble"]')?.textContent).toBe(
    "Planner Ready when you are.",
  );
});

it.each([
  ["no longer exists", "created", missingBot],
  ["was deleted", "deleted", existingBot],
] as const)("keeps the name without color or link when the bot %s", (_, status, peerBot) => {
  const { mention, onOpenBot } = renderMessage(
    [{ kind: "text", text: "Planner is gone." }],
    peerBot,
    [planner(status)],
  );
  expect(mention.textContent).toBe("Planner");
  expect(mention.tagName).toBe("SPAN");
  expect(mention.querySelector("span[dir]")?.getAttribute("style")).toBeNull();
  expect(onOpenBot).not.toHaveBeenCalled();
});

it("shows an announcement with no reply yet on its own", () => {
  const { mention, onOpenBot } = renderMessage([planner()], existingBot);
  expect(mention.textContent).toBe("Planner");
  expect(onOpenBot).toHaveBeenCalledWith("child");
});

it("names the bot once across a reply's text blocks", () => {
  renderMessage(
    [
      { kind: "text", text: "Setting up." },
      { kind: "text", text: "Planner is ready." },
    ],
    existingBot,
    [planner()],
  );
  expect(container.querySelectorAll('[data-testid="bot-mention"]')).toHaveLength(1);
  expect(container.textContent).toContain("Setting up.");
  expect(container.textContent).toContain("Planner is ready.");
});

it("keeps an edit made after a save when the saved status arrives late", async () => {
  const draft = {
    kind: "skill_draft" as const,
    skillId: "skill",
    name: "Weekly report",
    goal: "Send the weekly report",
    playbook: {
      whenToUse: "Fridays",
      inputs: [],
      steps: ["Collect"],
      howToCheck: "",
      whatToReturn: "",
      approvalBoundaries: "",
      failureHandling: "",
    },
    status: "draft" as const,
  };
  const render = (block: typeof draft | (Omit<typeof draft, "status"> & { status: "saved" })) =>
    root.render(
      <MessageView
        rpc={rpc}
        artifactTarget={{ botId: "parent" }}
        canAnswer={false}
        canDismiss={false}
        message={{
          id: "message",
          threadId: "thread",
          seq: 1,
          role: "bot",
          createdAt: new Date().toISOString(),
          blocks: [block],
        }}
        onAnswer={vi.fn()}
        onOpenBot={vi.fn()}
        onOpenPeerMessages={vi.fn()}
        peerBot={existingBot}
        onRefresh={() => Promise.reject(new Error("offline"))}
        onBotChanged={vi.fn()}
        onAddRoutine={vi.fn()}
        voiceReady={false}
        speaking={false}
        callHoldsSpeaker={false}
        onSpeak={vi.fn()}
        onOpenComputer={vi.fn()}
        onReleaseComputer={vi.fn()}
        showToolActivity={false}
        onReply={vi.fn()}
        onMarkUnread={vi.fn()}
        onReact={vi.fn()}
      />,
    );
  act(() => render(draft));
  const card = () => container.querySelector('[data-testid="skill-draft-card"]')!;
  const button = () =>
    [...card().querySelectorAll("button")].find((b) => /^Save/.test(b.textContent ?? ""))!;
  await act(async () => button().click());
  expect(button().textContent).toBe("Saved");

  const edit = () => [...card().querySelectorAll("button")].find((b) => b.textContent === "Edit")!;
  act(() => edit().click());
  let input = card().querySelector("input")!;
  const type = (value: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  type("Edited");
  act(() => render({ ...draft, status: "saved" }));

  expect(input.value).toBe("Edited");
  expect(button().textContent).toBe("Save skill");

  // A different skill loads its own fields and opens as its summary, not in the editor.
  act(() => render({ ...draft, skillId: "other", name: "Other" }));
  expect(card().querySelector("input")).toBeNull();
  act(() => edit().click());
  input = card().querySelector("input")!;
  expect(input.value).toBe("Other");

  // A second save is not undone when the first save's status arrives after it.
  await act(async () => button().click());
  type("Newer");
  await act(async () => button().click());
  act(() => render({ ...draft, skillId: "other", name: "Other", status: "saved" }));
  expect(input.value).toBe("Newer");
  expect(button().textContent).toBe("Saved");
});

const ana = { id: "user-a", name: "Ana" };
const authored: ThreadMessage = {
  id: "message",
  threadId: "thread",
  seq: 1,
  role: "user",
  author: ana,
  blocks: [{ kind: "text", text: "Book the table" }],
  createdAt: new Date().toISOString(),
};

function renderAuthored(message: ThreadMessage, meId = "user-b") {
  renderView(message.role, message.blocks, { message, meId });
  const bubble = container.querySelector<HTMLElement>('[data-testid="message-user-bubble"]');
  if (!bubble?.parentElement) throw new Error("user bubble missing");
  return { bubble, row: bubble.parentElement };
}

it("names someone else's message and keeps it on the people side", () => {
  const { bubble, row } = renderAuthored(authored);

  expect(container.textContent).toBe("AnaBook the table");
  expect(row.className).toContain("justify-end");
  expect(bubble.className).toContain("bg-muted");
  expect(bubble.className).not.toContain("bg-chat-user");
});

it("marks only my own bubble as the chat colour a quoted passage is lit against", () => {
  const body = (bubble: HTMLElement) =>
    bubble.querySelector<HTMLElement>("[data-quote-message-id]")!;
  expect(body(renderAuthored(authored, ana.id).bubble).dataset.quoteSurface).toBe("accent");
  expect(body(renderAuthored(authored).bubble).dataset.quoteSurface).toBeUndefined();
});

function actionsLabel() {
  return container
    .querySelector('[role="group"][aria-label^="Message actions"]')
    ?.getAttribute("aria-label");
}

it("names the sender in another person's message actions", () => {
  renderAuthored(authored);

  expect(actionsLabel()).toContain("Ana");
});

it("leaves my own message actions without a sender name", () => {
  renderAuthored(authored, ana.id);

  expect(actionsLabel()).toMatch(/^Message actions, /);
  expect(actionsLabel()).not.toContain("Ana");
});

it("keeps my own message unnamed on the right", () => {
  const { bubble, row } = renderAuthored(authored, ana.id);

  expect(container.textContent).toBe("Book the table");
  expect(row.className).toContain("justify-end");
  expect(bubble.className).toContain("bg-chat-user");
});

const quotedReply: ThreadMessage = {
  ...authored,
  author: undefined,
  replyToMessageId: "parent",
  replyQuote: "Find us",
  replyQuoteComment: "somewhere quiet",
  replyPreview: { role: "user", author: ana, text: "Find us a restaurant" },
  extraReplyQuotes: [{ messageId: "ana-message", role: "user", text: "At eight" }],
};

it("puts a reply's quotes inside my bubble, above its words and out of what can be quoted", () => {
  const { bubble } = renderAuthored(quotedReply, "user-b");

  const wells = bubble.querySelector<HTMLElement>('[data-testid="reply-quote-wells"]')!;
  expect(wells.dataset.surface).toBe("accent");
  expect([...wells.querySelectorAll("li")].map((well) => well.textContent)).toEqual([
    "Ana: Find ussomewhere quiet",
    "At eight",
  ]);
  const body = bubble.querySelector<HTMLElement>("[data-quote-message-id]")!;
  expect(body.textContent).toBe("Book the table");
  expect(wells.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(container.querySelectorAll('[data-testid="message-user-bubble"]')).toHaveLength(1);
});

it("draws a reply made only of quotes as a bubble of its wells", () => {
  renderAuthored({ ...quotedReply, blocks: [] }, "user-b");

  const bubbles = container.querySelectorAll<HTMLElement>('[data-testid="message-user-bubble"]');
  expect(bubbles).toHaveLength(1);
  expect(bubbles[0]!.className).toContain("bg-chat-user");
  expect(bubbles[0]!.querySelectorAll('[data-testid="reply-quote-wells"] > li')).toHaveLength(2);
});

it("puts a bot reply's quotes inside its bubble on the grey surface", () => {
  renderView("bot", [{ kind: "text", text: "Here you go" }], {
    message: {
      ...quotedReply,
      role: "bot",
      botId: "bot",
      blocks: [{ kind: "text", text: "Here you go" }],
    },
  });

  const bubble = container.querySelector<HTMLElement>('[data-testid="message-bot-bubble"]')!;
  const wells = bubble.querySelector<HTMLElement>('[data-testid="reply-quote-wells"]')!;
  expect(wells.dataset.surface).toBeUndefined();
  expect(bubble.querySelector("[data-quote-message-id]")?.textContent).toBe("Here you go");
});

function readAloudItem() {
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (entry) => entry.textContent === "Read aloud",
  );
}

async function openMore() {
  const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="More"]');
  await act(async () => trigger?.click());
}

it("reads the message aloud from its menu", async () => {
  const onSpeak = vi.fn();
  renderView("bot", [{ kind: "text", text: "Hello" }], { onSpeak, voiceReady: true });
  await openMore();
  await act(async () => readAloudItem()?.click());
  expect(onSpeak).toHaveBeenCalledTimes(1);
  expect(onSpeak.mock.calls[0]?.[0]).toMatchObject({ id: "message" });
});

it("disables starting a read while a call holds the speaker, keeping stop available", async () => {
  renderView("bot", [{ kind: "text", text: "Hello" }], {
    voiceReady: true,
    callHoldsSpeaker: true,
  });
  await openMore();
  expect(readAloudItem()?.getAttribute("aria-disabled")).toBe("true");

  const onSpeak = vi.fn();
  renderView("bot", [{ kind: "text", text: "Hello" }], {
    voiceReady: true,
    callHoldsSpeaker: true,
    speaking: true,
    onSpeak,
  });
  const stop = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Stop reading aloud"]',
  );
  act(() => stop?.click());
  expect(onSpeak).toHaveBeenCalledTimes(1);
});

it("opens one counted peer line without an inline reply toggle", () => {
  const open = vi.fn();
  renderView(
    "bot",
    [{ kind: "bot_message_sent", toBotId: "peer", toBotName: "Researcher", text: "Request" }],
    {
      peerExchange: {
        peerBotId: "peer",
        peerBotName: "Researcher",
        count: 3,
        direction: "sent",
      },
      onOpenPeerMessages: open,
    },
  );
  const line = container.querySelector<HTMLButtonElement>('[data-testid="peer-receipt-chip"]');
  expect(line?.getAttribute("aria-label")).toBe("3 messages with Researcher");
  expect(container.querySelector('[data-testid="peer-replies-toggle"]')).toBeNull();
  act(() => line?.click());
  expect(open).toHaveBeenCalledWith({ peerBotId: "peer", peerBotName: "Researcher" });
});

it("sends a settings Undo through the chat's space client", async () => {
  const spaceRpc = { bots: { update: vi.fn(async () => ({})) } };
  renderView(
    "bot",
    [
      {
        kind: "ask",
        text: "Settings updated",
        status: "answered",
        settingsUpdate: {
          botId: "bot-1",
          before: { modelProvider: null, modelId: null, thinkingLevel: null },
          after: { modelProvider: "google", modelId: "gemini-3.8-flash", thinkingLevel: "high" },
        },
      },
    ],
    { rpc: spaceRpc as never },
  );
  const undo = [...container.querySelectorAll("button")].find((b) => b.textContent === "Undo");
  await act(async () => undo?.click());
  expect(spaceRpc.bots.update).toHaveBeenCalledTimes(1);
});

it("stops a background helper from its saved running card, never a turn's live one", () => {
  const spaceRpc = { threads: { stopHelper: vi.fn(async () => ({ ok: true })) } };
  const helper = (id: string): ThreadMessage => ({
    id,
    threadId: "thread",
    seq: 1,
    role: "bot",
    botId: "bot-1",
    createdAt: new Date().toISOString(),
    blocks: [{ kind: "subagent", agentId: id, name: "scout", task: "venues", status: "running" }],
  });
  const stopButton = () =>
    [...container.querySelectorAll("button")].find((button) => button.textContent === "Stop");
  renderView("bot", [], { message: helper("subagent:live"), rpc: spaceRpc as never });
  expect(stopButton()).toBeUndefined();
  renderView("bot", [], { message: helper("card-1"), rpc: spaceRpc as never });
  act(() => stopButton()?.click());
  expect(spaceRpc.threads.stopHelper).toHaveBeenCalledExactlyOnceWith({
    botId: "bot-1",
    messageId: "card-1",
  });
});

it("draws a reply's pictures in one row instead of one under another", async () => {
  vi.mocked(rpc.artifacts.get).mockResolvedValue({
    contentBase64: btoa("image"),
    mimeType: "image/png",
  } as never);
  vi.stubGlobal("URL", {
    createObjectURL: () => "blob:image",
    revokeObjectURL: () => undefined,
  });
  renderView("bot", [
    { kind: "image", artifactId: "a", mimeType: "image/png", name: "a.png" },
    { kind: "image", artifactId: "b", mimeType: "image/png", name: "b.png" },
    { kind: "image", artifactId: "c", mimeType: "image/png", name: "c.png" },
  ]);
  await act(async () => {});
  const tiles = [...container.querySelectorAll('[aria-label^="Show "]')];
  expect(tiles.map((tile) => tile.getAttribute("aria-label"))).toEqual([
    "Show a.png",
    "Show b.png",
    "Show c.png",
  ]);
  expect(new Set(tiles.map((tile) => tile.parentElement)).size).toBe(1);
});

it("lets a further quote whose source is not loaded jump through the server", () => {
  const onJumpToMessage = vi.fn();
  renderView("user", [{ kind: "text", text: "My response" }], {
    message: {
      id: "reply",
      threadId: "thread",
      seq: 200,
      role: "user",
      createdAt: new Date().toISOString(),
      blocks: [{ kind: "text", text: "My response" }],
      replyToMessageId: "first",
      replyQuote: "First span",
      replyPreview: { role: "bot", text: "First span" },
      extraReplyQuotes: [{ messageId: "older-parent", role: "bot", text: "Older passage" }],
    },
    quoteParents: [undefined],
    onJumpToMessage,
  });
  const extra = container.querySelector<HTMLElement>('[data-testid="reply-extra-preview"]')!;
  expect(extra.tagName).toBe("BUTTON");
  act(() => extra.click());
  expect(onJumpToMessage).toHaveBeenCalledWith("older-parent", "Older passage");
});
