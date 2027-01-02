// @vitest-environment ctrl-dom
import { i18n } from "@lingui/core";
import { SplitReplyBubblesContext } from "@rakazo/chat-ui/reply-bubbles";
import type { LinkFavicons } from "@rakazo/chat-ui/web";
import { LinkFaviconsContext } from "@rakazo/chat-ui/web";
import type { ThreadMessage } from "@rakazo/contracts";
import { userMentionTargets } from "@rakazo/core";
import type { ComponentProps } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rpc } from "../../../lib/query/rpc";
import { PointPanelContext } from "../point-ask/point-panel-context";
import { pointPanelParts } from "../point-ask/point-panel-parts";
import { MessageView } from "./message-view";

const skills = vi.hoisted(() => ({
  updateDraft: vi.fn(async () => ({})),
  save: vi.fn(async () => ({})),
  testRun: vi.fn(async () => ({ runId: "run" })),
}));
vi.mock("../../../lib/query/rpc", () => ({ rpc: { skills, artifacts: { get: vi.fn() } } }));

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  i18n.loadAndActivate({ locale: "en", messages: {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // The product card row measures itself to place its arrows.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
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
  {
    panel = false,
    split = false,
    favicons = null,
  }: { panel?: boolean; split?: boolean; favicons?: LinkFavicons | null } = {},
) {
  const message: ThreadMessage = {
    id: "message",
    threadId: "thread",
    seq: 1,
    role,
    createdAt: new Date().toISOString(),
    blocks,
  };
  const view = (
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
      onViewReplies={vi.fn()}
      onMarkUnread={vi.fn()}
      onReact={vi.fn()}
      {...props}
    />
  );
  act(() =>
    root.render(
      <LinkFaviconsContext value={favicons}>
        <SplitReplyBubblesContext value={split}>
          {panel ? (
            <PointPanelContext value={{ icons: new Map(), since: null, ...pointPanelParts }}>
              {view}
            </PointPanelContext>
          ) : (
            view
          )}
        </SplitReplyBubblesContext>
      </LinkFaviconsContext>,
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

it("groups bot paragraphs under one quote region and one set of message actions", () => {
  const text = "First line\nnext line\n\n- one\n\n- two\n\nDone.";
  const blocks: ThreadMessage["blocks"] = [{ kind: "text", text }];
  const bubbles = () => [...container.querySelectorAll('[data-testid="message-bot-bubble"]')];
  const onReply = vi.fn();
  renderView("bot", blocks);
  expect(bubbles()).toHaveLength(1);
  renderView("bot", blocks, { onReply }, { split: true });
  expect(bubbles()).toHaveLength(3);
  expect(bubbles()[1]?.querySelectorAll("li")).toHaveLength(2);
  const region = container.querySelector('[data-quote-message-id="message"]');
  expect(region).not.toBeNull();
  expect(bubbles().every((bubble) => bubble.closest("[data-quote-message-id]") === region)).toBe(
    true,
  );
  expect(container.querySelectorAll('[data-testid="message-hover-actions"]')).toHaveLength(1);
  act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!.click());
  expect(onReply.mock.calls[0]?.[0]).toMatchObject({ id: "message", blocks });

  renderView("user", blocks, {}, { split: true });
  expect(container.querySelectorAll('[data-testid="message-user-bubble"]')).toHaveLength(1);
});

it("only visible tool cards separate adjacent text with no blank line", () => {
  const blocks: ThreadMessage["blocks"] = [
    { kind: "text", text: "One." },
    { kind: "steps", steps: [{ label: "Check dates", count: 1 }] },
    { kind: "text", text: "Two." },
  ];
  const bubbles = () => container.querySelectorAll('[data-testid="message-bot-bubble"]');
  renderView("bot", blocks, {}, { split: true });
  expect(bubbles()).toHaveLength(1);
  expect(bubbles()[0]?.textContent).toContain("Two.");
  expect(container.querySelectorAll('[data-testid="message-hover-actions"]')).toHaveLength(1);
  renderView("bot", blocks, { showToolActivity: true }, { split: true });
  expect(bubbles()).toHaveLength(2);
  expect(container.querySelector('[data-testid="tool-activity-line"]')).not.toBeNull();
});

it("waits for the entire reply to finish before loading favicons in earlier bubbles", async () => {
  const load = vi.fn(async () => ({ icon: null }));
  const options = { split: true, favicons: { load } };
  const text = "https://first-bubble.example.test/\n\nhttps://last-bubble.example.test/";
  renderView("bot", [{ kind: "progress", text }], {}, options);
  expect(load).not.toHaveBeenCalled();
  renderView("bot", [{ kind: "text", text }], {}, options);
  await act(async () => {});
  expect(load).toHaveBeenCalledTimes(2);
});

it("keeps previous bubbles mounted and the cursor in the last bubble while a code fence streams", () => {
  const render = (text: string) =>
    renderView("bot", [{ kind: "progress", text }], {}, { split: true });
  render("Example");
  const bubble = '[data-testid="message-bot-bubble"]';
  const first = container.querySelector(bubble);
  render("Example\n\n```js\nconst x = 1;\n\nconsole.log(x)");
  const bubbles = container.querySelectorAll(bubble);
  expect(bubbles).toHaveLength(2);
  expect(bubbles[0]).toBe(first);
  expect(bubbles[1]?.querySelector("pre")?.textContent).toContain("console.log(x)");
  expect(container.querySelectorAll(".rk-chat-markdown-cursor")).toHaveLength(1);
  expect(bubbles[1]?.querySelector(".rk-chat-markdown-cursor")).not.toBeNull();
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
  await act(() => vi.dynamicImportSettled());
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

it("names someone else's message", () => {
  const { bubble } = renderAuthored(authored);

  expect(container.textContent).toBe("AAnaBook the table");
  expect(bubble.style.backgroundColor).not.toBe("");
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

it("keeps my own message unnamed", () => {
  renderAuthored(authored, ana.id);

  expect(container.textContent).toBe("Book the table");
});

it("hides the reply preview on bot answers and inside the focused chain", () => {
  const reply = {
    ...authored,
    replyToMessageId: "parent",
    replyPreview: { role: "user" as const, text: "Original" },
  };
  renderView("bot", reply.blocks, { message: { ...reply, role: "bot" } });
  expect(container.querySelector('[data-testid="reply-parent-preview"]')).toBeNull();
  renderView("user", reply.blocks, { message: reply, onViewReplies: undefined });
  expect(container.querySelector('[data-testid="reply-parent-preview"]')).toBeNull();
});

it("names the person a reply quotes instead of saying You", () => {
  renderAuthored({
    ...authored,
    author: undefined,
    replyToMessageId: "parent",
    replyPreview: { role: "user", author: ana, text: "Find us a restaurant" },
  });

  expect(container.querySelector('[data-testid="reply-parent-preview"]')?.textContent).toContain(
    "Ana: Find us a restaurant",
  );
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

it.each<ThreadMessage["blocks"]>([
  [{ kind: "text", text: "Hello" }],
  [
    {
      kind: "products",
      items: [{ title: "Kettle", price: "$32", images: ["https://images.example.test/photo.png"] }],
    },
  ],
])("reads the message aloud from its menu (%j)", async (...blocks) => {
  const onSpeak = vi.fn();
  renderView("bot", blocks, { onSpeak, voiceReady: true });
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

it("prefers the live bot name over a stale receipt name on collapsed peer lines", () => {
  const open = vi.fn();
  renderView(
    "user",
    [{ kind: "bot_message_received", fromBotId: "chief", fromBotName: "J_hVSQ", text: "Ping" }],
    {
      peerBot: (id) => (id === "chief" ? { name: "Chief", color: "blue" } : undefined),
      peerExchange: {
        peerBotId: "chief",
        peerBotName: "J_hVSQ",
        count: 1,
        direction: "received",
      },
      onOpenPeerMessages: open,
    },
  );
  const line = container.querySelector<HTMLButtonElement>('[data-testid="peer-receipt-chip"]');
  expect(line?.getAttribute("aria-label")).toBe("Message from Chief");
  act(() => line?.click());
  expect(open).toHaveBeenCalledWith({ peerBotId: "chief", peerBotName: "Chief" });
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
    [...container.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "Stop",
    );
  renderView("bot", [], { message: helper("subagent:live"), rpc: spaceRpc as never });
  expect(stopButton()).toBeUndefined();
  renderView("bot", [], {
    message: helper("card-1"),
    artifactTarget: { groupId: "group" },
    rpc: spaceRpc as never,
  });
  act(() => stopButton()?.click());
  expect(spaceRpc.threads.stopHelper).toHaveBeenCalledExactlyOnceWith({
    groupId: "group",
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

it("shows a point capture only as the app icon in the point panel, without hover actions", () => {
  const blocks: ThreadMessage["blocks"] = [
    { kind: "point_source", app: "Files", role: "region", label: "Region", imageArtifactId: "cap" },
    { kind: "image", artifactId: "cap", mimeType: "image/png", name: "screen-region.png" },
    { kind: "image", artifactId: "own", mimeType: "image/png", name: "mine.png" },
    { kind: "text", text: "What is this?" },
  ];
  const actions = () => container.querySelector('[data-testid="message-hover-actions"]');
  renderView("user", blocks);
  expect(container.textContent).toContain("screen-region.png");
  expect(actions()).not.toBeNull();
  renderView("user", blocks, {}, { panel: true });
  expect(container.textContent).not.toContain("screen-region.png");
  expect(container.textContent).toContain("mine.png");
  expect(container.querySelector('[aria-label="Files"]')).not.toBeNull();
  expect(actions()).toBeNull();
});

it("puts the actions on the last text of a reply split into several bubbles", () => {
  renderView("bot", [
    { kind: "text", text: "First part" },
    { kind: "image", artifactId: "a", mimeType: "image/png", name: "a.png" },
    { kind: "text", text: "Last part" },
  ]);
  const rails = container.querySelectorAll('[data-testid="message-hover-rail"]');
  expect(rails).toHaveLength(1);
  expect(rails[0]!.parentElement!.textContent).toContain("Last part");
});

it("opens a direct chat mention but keeps the same name in a URL and email literal", () => {
  const onOpenBot = vi.fn();
  renderView(
    "user",
    [{ kind: "text", text: "https://example.test/@Coder team@Coder.test ask @Coder!" }],
    {
      onOpenBot,
      mentionTargets: (text) =>
        userMentionTargets([], text, [{ id: "coder", name: "Coder", color: "orange" }]),
    },
  );
  const bubble = container.querySelector('[data-testid="message-user-bubble"]')!;
  const chips = [...bubble.querySelectorAll("button")].filter(
    (button) => button.textContent === "@Coder",
  );
  expect(chips).toHaveLength(1);
  act(() => chips[0]!.click());
  expect(onOpenBot).toHaveBeenCalledWith("coder");
});

it("switches a formatted message back to its complete source and back again", async () => {
  const text = "**Update** ~~[Read more](https://example.test/news?q=1)~~\n\n> Draft";
  renderView("user", [{ kind: "text", text }]);
  const bubble = () => container.querySelector('[data-testid="message-user-bubble"]')!;
  expect(bubble().querySelector("strong")?.textContent).toBe("Update");
  expect(bubble().querySelector("a s")?.textContent).toContain("example.test");
  expect(bubble().querySelector("em")?.textContent).toBe("Draft");
  async function choose(label: string) {
    await openMore();
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (entry) => entry.textContent === label,
    );
    await act(async () => item!.click());
  }
  await choose("Show original");
  expect(bubble().textContent).toBe(text);
  await choose("Show formatted");
  expect(bubble().querySelector("strong")?.textContent).toBe("Update");
});
