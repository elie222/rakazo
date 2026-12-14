// @vitest-environment jsdom
import type { MessageBlock, ThreadMessage } from "@rakazo/contracts";
import { act, useCallback, useMemo, useRef } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rpc } from "../../../lib/query/rpc";
import { Transcript } from "./transcript";

const messageRenders = vi.hoisted(() => new Map<string, number>());
// jsdom has no AnimationEvent, and without it React never delivers animationend.
vi.hoisted(() => {
  window.AnimationEvent ??= Event as unknown as typeof AnimationEvent;
});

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
}: {
  messages: ThreadMessage[];
  onReply?: (message: ThreadMessage) => void;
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
      running={false}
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

// A pinned clock, so "created in the last few seconds" does not depend on how fast the run is.
const NOW = new Date("2026-11-30T12:00:00.000Z");
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

function fresh(id: string, text: string, role: ThreadMessage["role"] = "bot"): ThreadMessage {
  return { ...message(id, text), role, createdAt: NOW.toISOString() };
}

function rowClass(id: string) {
  return container.querySelector(`[data-message-id="${id}"]`)?.className ?? "";
}

function arrive() {
  const history = [fresh("first", "One"), fresh("second", "Two")];
  act(() => root.render(<Host messages={history} />));
  act(() => root.render(<Host messages={[...history, fresh("third", "Three")]} />));
  return history;
}

it("plays the enter motion only for a message that arrives while the chat is open", () => {
  arrive();
  expect(rowClass("third")).toContain("animate-in");
  expect(rowClass("third")).toContain("motion-reduce:animate-none");
  expect(rowClass("first")).not.toContain("animate-in");
  expect(rowClass("second")).not.toContain("animate-in");
});

it("adds no motion to another row while text streams into the arriving one", () => {
  const history = arrive();
  act(() => root.render(<Host messages={[...history, fresh("third", "Three, and more")]} />));
  expect(rowClass("third")).toContain("animate-in");
  expect(rowClass("second")).not.toContain("animate-in");
});

it("drops the enter motion once it has played", () => {
  arrive();
  const row = container.querySelector('[data-message-id="third"]');
  act(() => {
    row?.dispatchEvent(new Event("animationend", { bubbles: true }));
  });
  expect(rowClass("third")).not.toContain("animate-in");
});

it("stays still for older rows, late history and a stale catch-up", () => {
  const history = [fresh("second", "Two")];
  act(() => root.render(<Host messages={[]} />));
  act(() => root.render(<Host messages={history} />));
  expect(rowClass("second")).not.toContain("animate-in");

  act(() => root.render(<Host messages={[fresh("first", "One"), ...history]} />));
  expect(rowClass("first")).not.toContain("animate-in");

  const caughtUp = message("caught-up", "Sent while offline");
  act(() => root.render(<Host messages={[fresh("first", "One"), ...history, caughtUp]} />));
  expect(rowClass("caught-up")).not.toContain("animate-in");
});

it("marks no row with reduced motion, where no animation would end to retire it", () => {
  const matchMedia = vi
    .spyOn(window, "matchMedia")
    .mockImplementation(
      (query) => ({ matches: query.includes("reduce"), media: query }) as MediaQueryList,
    );
  const history = [fresh("first", "One")];
  act(() => root.render(<Host messages={history} />));
  act(() => root.render(<Host messages={[...history, fresh("second", "Two")]} />));
  expect(rowClass("second")).not.toContain("animate-in");
  matchMedia.mockRestore();
});

it("plays the motion for another person's message that lands with the stored send", () => {
  const history = [fresh("first", "One")];
  act(() => root.render(<Host messages={history} />));
  act(() => root.render(<Host messages={[...history, fresh("pending:nonce", "Hello", "user")]} />));
  const theirs = fresh("theirs", "Hi all", "user");
  act(() =>
    root.render(<Host messages={[...history, theirs, fresh("stored", "Hello", "user")]} />),
  );
  expect(rowClass("theirs")).toContain("animate-in");
  expect(rowClass("stored")).not.toContain("animate-in");
});

it("plays the motion for a message that lands while a send is still pending", () => {
  const history = [fresh("first", "One")];
  const pending = fresh("pending:nonce", "Hello", "user");
  act(() => root.render(<Host messages={history} />));
  act(() => root.render(<Host messages={[...history, pending]} />));
  act(() => root.render(<Host messages={[...history, fresh("reply", "Hi"), pending]} />));
  expect(rowClass("reply")).toContain("animate-in");
});

it("does not replay the motion when a pending send turns into its stored message", () => {
  const history = [fresh("first", "One")];
  const pending = fresh("pending:nonce", "Hello", "user");
  act(() => root.render(<Host messages={history} />));
  act(() => root.render(<Host messages={[...history, pending]} />));
  expect(rowClass("pending:nonce")).toContain("animate-in");

  act(() => root.render(<Host messages={[...history, fresh("stored", "Hello", "user")]} />));
  expect(rowClass("stored")).not.toContain("animate-in");
});
