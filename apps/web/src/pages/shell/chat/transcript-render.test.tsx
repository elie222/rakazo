// @vitest-environment jsdom
import type { Bot, MessageBlock, ThreadMessage } from "@rakazo/contracts";
import { MODEL_RETRY_ACTIVITY, reduceLiveMessageBlocks } from "@rakazo/core";
import { act, useCallback, useMemo, useRef } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rpc } from "../../../lib/query/rpc";
import { PointPanelContext } from "../point-ask/point-panel-context";
import { pointPanelParts } from "../point-ask/point-panel-parts";
import { useBotCall } from "../use-bot-call";
import { Transcript } from "./transcript";

const messageRenders = vi.hoisted(() => new Map<string, number>());

vi.mock("./message-view", async () => {
  const { createPortal } = await import("react-dom");
  const { createElement, memo } = await import("react");
  return {
    MessageView: memo(function MessageView({
      message,
      separateAnswers,
    }: {
      message: { id: string };
      separateAnswers?: ReadonlySet<MessageBlock>;
    }) {
      messageRenders.set(message.id, (messageRenders.get(message.id) ?? 0) + 1);
      return createElement("div", {
        "data-testid": `message-${message.id}`,
        "data-separate-answer": separateAnswers ? "linked" : undefined,
        children:
          message.id === "second" ? createPortal(<div data-testid="popup" />, document.body) : null,
      });
    }),
  };
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  messageRenders.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  HTMLElement.prototype.scrollTo = () => undefined;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function message(id: string, text: string): ThreadMessage {
  return {
    id,
    threadId: "thread",
    seq: 1,
    role: "bot",
    createdAt: "2026-10-30T12:00:00.000Z",
    blocks: [{ kind: "text", text }],
  };
}

function Host({
  messages,
  onReply,
  running = false,
}: {
  messages: ThreadMessage[];
  onReply?: (message: ThreadMessage) => void;
  running?: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const artifactTarget = useMemo(() => ({ botId: "bot" }), []);
  const none = useMemo(() => new Set<string>(), []);
  const reply = useCallback(() => undefined, []);
  const resolved = useCallback(async () => undefined, []);
  const quote = useCallback(() => undefined, []);
  const peer = useCallback(() => undefined, []);
  const refresh = useCallback(async () => undefined, []);
  const answer = useCallback(async () => undefined, []);
  const react = useCallback(async () => undefined, []);
  return (
    <Transcript
      rpc={rpc}
      scrollRef={scrollRef}
      scrollRequest={null}
      onScrollRequestHandled={reply}
      followRequest={0}
      artifactTarget={artifactTarget}
      transcript={{
        messages,
        folded: new Map(),
        markerOf: new Map(),
        mergedInto: new Map(),
      }}
      showToolActivity={false}
      olderCursor={null}
      unreadAfterSeq={null}
      loadingOlder={false}
      answerableAskIds={none}
      dismissableAskIds={none}
      running={running}
      workingBots={[]}
      onLoadOlder={reply}
      onOpenBot={reply}
      onAnswer={answer}
      onReply={onReply ?? reply}
      onMarkUnread={reply}
      onQuote={quote}
      onReact={react}
      onJumpToMessage={reply}
      onOpenPeerMessages={peer}
      peerBot={peer}
      onRefresh={refresh}
      onBotChanged={refresh}
      onAddRoutine={quote}
      voiceReady={false}
      speakingMessageId={null}
      callHoldsSpeaker={false}
      onSpeak={reply}
      onOpenComputer={reply}
      onReleaseComputer={resolved}
    />
  );
}

it("draws one row for each peer's exchange", () => {
  const receipt = (id: string, peerId: string): ThreadMessage => ({
    ...message(id, ""),
    blocks: [{ kind: "bot_message_sent", toBotId: peerId, toBotName: peerId, text: "Request" }],
  });
  act(() =>
    root.render(
      <Host
        messages={[
          receipt("a1", "a"),
          receipt("b1", "b"),
          receipt("a2", "a"),
          message("reply", "Done"),
          receipt("a3", "a"),
        ]}
      />,
    ),
  );
  const rows = [...container.querySelectorAll("[data-message-id]")];
  expect(rows.map((row) => row.getAttribute("data-message-id"))).toEqual([
    "a1",
    "b1",
    "reply",
    "a3",
  ]);
});

it("keeps search context between calls until the next activity or reply", () => {
  let blocks: MessageBlock[] = [];
  const update = (event: Parameters<typeof reduceLiveMessageBlocks>[1]) => {
    blocks = reduceLiveMessageBlocks(blocks, event);
    act(() =>
      root.render(<Host running messages={[{ ...message("progress:run", ""), blocks }]} />),
    );
  };
  update({ type: "tool", name: "web_search" });
  update({ type: "tool", name: "web_search" });
  update({ type: "progress", payload: { activity: true, text: "" } });
  update({ type: "progress", payload: { thinkingDelta: "private" } });
  expect(container.textContent).toContain("Web searches · 2");
  expect(container.textContent).not.toContain("private");
  update({ type: "progress", payload: { activity: true, text: "Reading example.org" } });
  expect(container.textContent).toContain("Reading example.org");
  expect(container.textContent).not.toContain("Web searches");
  update({ type: "progress", payload: { delta: "Here are the results." } });
  expect(container.textContent).not.toContain("Reading example.org");
  expect(container.textContent).not.toContain("Web searches");
});

it("keeps an active retry visible while another bot writes and hides it once cleared", () => {
  const retry: ThreadMessage = {
    ...message("progress:one", ""),
    botId: "one",
    blocks: [{ kind: "progress", activity: true, modelRetry: true, text: "Fallback" }],
  };
  const writing: ThreadMessage = {
    ...message("progress:two", ""),
    botId: "two",
    blocks: [{ kind: "progress", text: "Draft" }],
  };
  act(() => root.render(<Host running messages={[retry, writing]} />));
  expect(container.textContent).toContain(MODEL_RETRY_ACTIVITY);
  act(() => root.render(<Host running messages={[writing]} />));
  expect(container.textContent).not.toContain(MODEL_RETRY_ACTIVITY);
});

it.each([false, true])(
  "leaves an unchanged message unrendered when a later one updates (mentions: %s)",
  (withMentions) => {
    const kept = message("kept", "Earlier");
    const announcement: ThreadMessage = {
      ...message("announcement", ""),
      blocks: [{ kind: "child_bot", botId: "child", name: "Planner", status: "created" }],
    };
    const earlier = withMentions ? [announcement, kept] : [kept];
    const live = message("progress:run", "Draft");
    act(() => root.render(<Host messages={[...earlier, live]} />));
    expect(messageRenders.get("kept")).toBe(1);
    expect(messageRenders.get("progress:run")).toBe(1);

    act(() =>
      root.render(<Host messages={[...earlier, message("progress:run", "Draft continues")]} />),
    );
    expect(messageRenders.get("kept")).toBe(1);
    expect(messageRenders.get("progress:run")).toBe(2);
    if (withMentions) {
      expect(messageRenders.has("announcement")).toBe(false);
      const renamed: ThreadMessage = {
        ...announcement,
        blocks: [{ kind: "child_bot", botId: "child", name: "Writer", status: "created" }],
      };
      act(() => root.render(<Host messages={[renamed, kept, live]} />));
      expect(messageRenders.get("kept")).toBe(2);
    }
  },
);

it("redraws a page card's reply only when a newer card supersedes it", () => {
  const card = (id: string, version: number): ThreadMessage => ({
    ...message(id, ""),
    botId: "bot",
    blocks: [{ kind: "page", pageId: "page", version, title: "Plan" }],
  });
  const reply = { ...message("reply", "Here is the plan"), botId: "bot" };
  const earlier = [card("card", 1), reply];
  act(() => root.render(<Host messages={[...earlier, message("progress:run", "Draft")]} />));
  act(() =>
    root.render(<Host messages={[...earlier, message("progress:run", "Draft continues")]} />),
  );
  expect(messageRenders.has("card")).toBe(false);
  expect(messageRenders.get("reply")).toBe(1);

  act(() => root.render(<Host messages={[...earlier, card("card-2", 2)]} />));
  expect(messageRenders.get("reply")).toBe(2);
});

it.each(["Build a plan", "👍"])(
  "only marks a question's answer as repeated while its user message is visible (%s)",
  (answer) => {
    const question: ThreadMessage = {
      ...message("question", ""),
      blocks: [
        {
          kind: "ask",
          text: "What next?",
          status: "answered",
          answer,
          answerMessageId: "reply",
        },
      ],
    };
    const reply: ThreadMessage = {
      ...message("reply", answer),
      replyToMessageId: question.id,
      role: "user",
      seq: 2,
    };
    act(() => root.render(<Host messages={[question]} />));
    expect(
      container
        .querySelector('[data-testid="message-question"]')
        ?.getAttribute("data-separate-answer"),
    ).toBeNull();
    act(() => root.render(<Host messages={[question, reply]} />));
    expect(
      container
        .querySelector('[data-testid="message-question"]')
        ?.getAttribute("data-separate-answer"),
    ).toBe("linked");
    act(() => root.render(<Host messages={[question]} />));
    expect(
      container
        .querySelector('[data-testid="message-question"]')
        ?.getAttribute("data-separate-answer"),
    ).toBeNull();
  },
);

it("animates a reaction that lands while the chat is open, not the ones already there", () => {
  const target = message("target", "Hello");
  const reaction = (id: string, emoji: string): ThreadMessage => ({
    ...message(id, emoji),
    seq: 2,
    role: "user",
    replyToMessageId: "target",
  });
  const motions = () =>
    [...container.querySelectorAll("[data-testid=message-reactions] [data-motion]")].map((chip) =>
      chip.getAttribute("data-motion"),
    );
  act(() => root.render(<Host messages={[target, reaction("r1", "👍")]} />));
  expect(motions()).toEqual(["still"]);
  act(() => root.render(<Host messages={[target, reaction("r1", "👍"), reaction("r2", "🎉")]} />));
  expect(motions()).toEqual(["still", "enter"]);
  act(() => root.render(<Host messages={[target]} />));
  expect(motions()).toEqual(["exit", "exit"]);
});

it("replies to the swiped message on release and leaves controls alone", () => {
  const target = message("second", "Reply here");
  const reply = vi.fn();
  act(() =>
    root.render(<Host messages={[message("pending:first", "Sending"), target]} onReply={reply} />),
  );
  const bubble = container.querySelector('[data-testid="message-second"]')!;
  const button = document.createElement("button");
  const audio = document.createElement("audio");
  const video = document.createElement("video");
  audio.controls = video.controls = true;
  bubble.append(button, audio, video);
  function touch(node: Element, type: string, pageX: number) {
    const points = [{ pageX, pageY: 100 } as Touch];
    return node.dispatchEvent(
      new TouchEvent(type, {
        cancelable: true,
        bubbles: true,
        touches: type === "touchend" ? [] : points,
        changedTouches: points,
      }),
    );
  }
  for (const node of [
    button,
    audio,
    video,
    document.querySelector('[data-testid="popup"]')!,
    container.querySelector('[data-testid="message-pending:first"]')!,
  ]) {
    touch(node, "touchstart", 100);
    expect(touch(node, "touchend", 170)).toBe(true);
  }
  touch(bubble, "touchstart", 100);
  touch(bubble, "touchmove", 170);
  document.body.dispatchEvent(
    new TouchEvent("touchstart", { bubbles: true, touches: [{}, {}] as Touch[] }),
  );
  touch(bubble, "touchend", 170);
  touch(bubble, "touchstart", 100);
  touch(bubble, "touchmove", 170);
  expect(reply).not.toHaveBeenCalled();
  touch(bubble, "touchend", 170);
  expect(reply).toHaveBeenCalledExactlyOnceWith(target);
  reply.mockClear();
  button.dataset.messageAttachment = "";
  const photo = document.createElement("img");
  button.append(photo);
  touch(photo, "touchstart", 100);
  expect(touch(photo, "touchend", 100)).toBe(true);
  expect(reply).not.toHaveBeenCalled();
  touch(photo, "touchstart", 100);
  touch(photo, "touchmove", 170);
  expect(touch(photo, "touchend", 170)).toBe(false);
  expect(reply).toHaveBeenCalledExactlyOnceWith(target);
});

it("shows only the pointed exchange in the point panel, the bot alone first and then dots before what it is doing", () => {
  const at = (id: string, seq: number): ThreadMessage => ({ ...message(id, id), seq });
  const show = (live?: MessageBlock[]) =>
    act(() =>
      root.render(
        <PointPanelContext value={{ icons: new Map(), since: 5, ...pointPanelParts }}>
          <Host
            messages={[
              at("old", 3),
              at("asked", 5),
              at("answer", 6),
              ...(live ? [{ ...at("progress:run", 0), blocks: live }] : []),
            ]}
            running
          />
        </PointPanelContext>,
      ),
    );
  const working = () => container.querySelector<HTMLElement>('[data-testid="point-working"]');
  const dots = () => working()?.querySelector(':scope > [aria-hidden="true"]');
  show();
  expect(container.querySelector('[data-testid="message-old"]')).toBeNull();
  for (const id of ["asked", "answer"])
    expect(container.querySelector(`[data-testid="message-${id}"]`)).not.toBeNull();
  expect(container.textContent).not.toContain("Open in Rakazo");
  expect(working()?.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("Thinking…");
  expect(working()?.textContent).toBe("");
  expect(dots()).toBeNull();
  show([{ kind: "progress", text: "Using service: Linear", activity: true }]);
  expect(working()?.textContent).toBe("Working in Linear");
  expect(dots()?.children).toHaveLength(3);
  expect(working()?.querySelector('[role="img"]')).toBeNull();
  show([{ kind: "progress", text: "Fallback", activity: true, modelRetry: true }]);
  expect(working()?.textContent).toBe(MODEL_RETRY_ACTIVITY);
  show([{ kind: "steps", steps: [{ label: "Used Linear", count: 1 }] }]);
  expect(working()?.textContent).toBe("Putting it together");
  expect(dots()?.children).toHaveLength(3);
});

it("offers a call only once the voice status is known", () => {
  let result: ReturnType<typeof useBotCall> | undefined;
  function CallHost({ voiceStatus }: { voiceStatus: null | undefined }) {
    result = useBotCall({
      bot: { id: "bot", name: "Helper" } as Bot,
      phoneCallsEnabled: true,
      voiceStatus,
      openVoiceSettings: vi.fn(),
      spaceId: null,
    });
    return null;
  }
  act(() => root.render(<CallHost voiceStatus={undefined} />));
  expect(result?.voiceCall?.loading).toBe(true);
  expect(result?.onCallBack).toBeUndefined();
  act(() => root.render(<CallHost voiceStatus={null} />));
  expect(result?.voiceCall?.loading).toBe(false);
  expect(result?.onCallBack).toBeDefined();
});

it("keeps the transcript callback stable and opens the current voice settings", () => {
  const bot = { id: "bot", name: "Helper" } as Bot;
  const first = vi.fn();
  const latest = vi.fn();
  let callback: (() => void) | undefined;
  function CallHost({ open }: { open: () => void }) {
    callback = useBotCall({
      bot,
      phoneCallsEnabled: true,
      voiceStatus: null,
      openVoiceSettings: open,
      spaceId: null,
    }).onCallBack;
    return null;
  }
  act(() => root.render(<CallHost open={first} />));
  const original = callback;
  act(() => root.render(<CallHost open={latest} />));
  expect(callback).toBe(original);
  act(() => callback?.());
  expect(latest).toHaveBeenCalledOnce();
  expect(first).not.toHaveBeenCalled();
});
