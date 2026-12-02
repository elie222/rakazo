// @vitest-environment jsdom
import type { ThreadMessage } from "@rakazo/contracts";
import { foldPeerReplies } from "@rakazo/core";
import type { ComponentProps, ReactNode, RefObject } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rpc } from "../../../lib/query/rpc";
import { Transcript } from "./transcript";

const stableT = (strings: TemplateStringsArray, ...values: unknown[]) =>
  String.raw(strings, ...values);

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({ t: stableT }),
}));

vi.mock("../../../lib/query/rpc", () => ({ rpc: {} }));

const BOT = "bot-1";

let container: HTMLDivElement;
let root: Root;
let scrollRef: RefObject<HTMLDivElement | null>;
let seq = 0;
let reducedMotion = false;
let animate: ReturnType<typeof vi.fn>;

beforeEach(() => {
  seq = 0;
  reducedMotion = false;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: query.includes("prefers-reduced-motion") && reducedMotion,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
  animate = vi.fn();
  HTMLElement.prototype.scrollTo = vi.fn();
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.animate = animate as unknown as HTMLElement["animate"];
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  scrollRef = { current: container };
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function message(
  id: string,
  role: ThreadMessage["role"],
  text: string,
  extra: Partial<ThreadMessage> = {},
): ThreadMessage {
  seq += 1;
  return {
    id,
    threadId: "thread",
    seq,
    role,
    ...(role === "bot" ? { botId: BOT } : {}),
    createdAt: "2026-11-11T12:00:00.000Z",
    blocks: text ? [{ kind: "text", text }] : [],
    ...extra,
  };
}

function renderTranscript(
  messages: ThreadMessage[],
  overrides: Partial<ComponentProps<typeof Transcript>> = {},
) {
  const onJumpToMessage = vi.fn();
  const props: ComponentProps<typeof Transcript> = {
    scrollRef,
    scrollRequest: null,
    onScrollRequestHandled: vi.fn(),
    followRequest: 0,
    callHoldsSpeaker: false,
    artifactTarget: { botId: BOT },
    meId: "viewer",
    transcript: foldPeerReplies(messages, { includePeerReceipts: true }),
    showToolActivity: false,
    olderCursor: null,
    unreadAfterSeq: null,
    loadingOlder: false,
    answerableAskIds: new Set<string>(),
    dismissableAskIds: new Set<string>(),
    running: false,
    workingBots: [],
    onLoadOlder: vi.fn(),
    onOpenBot: vi.fn(),
    onAnswer: vi.fn(),
    onReply: vi.fn(),
    onMarkUnread: vi.fn(),
    onQuote: vi.fn(),
    onReact: vi.fn(),
    onJumpToMessage,
    onOpenPeerMessages: vi.fn(),
    memberName: () => undefined,
    peerBot: () => ({ name: "Helper", color: "blue" }),
    onRefresh: vi.fn(),
    onBotChanged: vi.fn(),
    onAddRoutine: vi.fn(),
    voiceReady: false,
    speakingMessageId: null,
    onSpeak: vi.fn(),
    onOpenComputer: vi.fn(),
    onReleaseComputer: vi.fn(),
    rpc,
    ...overrides,
  };
  act(() => root.render(<Transcript {...props} />));
  return { onJumpToMessage, props };
}

const quoteLines = (replyId: string) => [
  ...container.querySelectorAll<HTMLElement>(
    `[data-message-id="${replyId}"] [data-testid="quote-jump"]`,
  ),
];

/** The page a stack of quotes was made from: two sources still loaded, one that is not. */
function quotedStack(extra: Partial<ThreadMessage> = {}) {
  return [
    message("source-a", "bot", "Alpha source text"),
    message("source-b", "user", "Bravo source text", { author: { id: "viewer", name: "Me" } }),
    message("reply", "user", "why these?", {
      replyToMessageId: "source-a",
      replyQuote: "Alpha source",
      replyPreview: { role: "bot", botId: BOT, text: "Alpha source text" },
      extraReplyQuotes: [
        { messageId: "source-b", role: "user", text: "Bravo source" },
        { messageId: "paged-out", role: "user", text: "Charlie source" },
      ],
      ...extra,
    }),
  ];
}

it("jumps to the message a quote came from when its line is clicked", () => {
  const { onJumpToMessage } = renderTranscript(quotedStack());
  const lines = quoteLines("reply");
  expect(lines.map((line) => line.textContent)).toEqual([
    "Alpha source",
    "Bravo source",
    "Charlie source",
  ]);

  act(() => lines[0]?.click());
  // Each line names the passage it quotes, for the jump to show.
  expect(onJumpToMessage).toHaveBeenLastCalledWith("source-a", "Alpha source");
  act(() => lines[1]?.click());
  expect(onJumpToMessage).toHaveBeenLastCalledWith("source-b", "Bravo source");
  // A source outside the loaded page is still a jump: the server fetches the page around it.
  act(() => lines[2]?.click());
  expect(onJumpToMessage).toHaveBeenLastCalledWith("paged-out", "Charlie source");
  expect(onJumpToMessage).toHaveBeenCalledTimes(3);
});

it("leaves a quote whose first source was deleted as plain text, and keeps the others clickable", () => {
  const { onJumpToMessage } = renderTranscript(
    quotedStack({ replyToMessageId: undefined, replyPreview: null }),
  );
  const first = container.querySelector<HTMLElement>(
    '[data-message-id="reply"] [data-testid="reply-parent-preview"]',
  )!;
  expect(first.tagName).not.toBe("BUTTON");
  act(() => first.click());
  expect(onJumpToMessage).not.toHaveBeenCalled();
  const lines = quoteLines("reply");
  expect(lines).toHaveLength(2);
  act(() => lines[0]?.click());
  expect(onJumpToMessage).toHaveBeenCalledWith("source-b", "Bravo source");
});

it("names no passage when a plain reply's preview is clicked", () => {
  const { onJumpToMessage } = renderTranscript([
    message("source-a", "bot", "Alpha source text"),
    message("reply", "user", "why?", {
      replyToMessageId: "source-a",
      replyPreview: { role: "bot", botId: BOT, text: "Alpha source text" },
    }),
  ]);
  const preview = container.querySelector<HTMLElement>(
    '[data-message-id="reply"] [data-testid="reply-parent-preview"]',
  )!;
  act(() => preview.click());
  expect(onJumpToMessage).toHaveBeenCalledOnce();
  expect(onJumpToMessage).toHaveBeenCalledWith("source-a");
});

describe("highlighting the quoted passage", () => {
  let registry: Map<string, { ranges: Range[] }>;

  class FakeHighlight {
    ranges: Range[];
    constructor(...ranges: Range[]) {
      this.ranges = ranges;
    }
  }

  function withHighlightApi() {
    registry = new Map();
    vi.stubGlobal("Highlight", FakeHighlight);
    vi.stubGlobal("CSS", { escape: CSS.escape.bind(CSS), highlights: registry });
  }

  const sourceRow = (id: string) => container.querySelector(`[data-message-id="${id}"]`)!;
  const rowFlashes = (id: string) =>
    animate.mock.contexts.filter((context) => context === sourceRow(id)).length;
  const passage = () => registry.get("rk-quote-jump")?.ranges.map((range) => range.toString());

  beforeEach(() => {
    vi.useFakeTimers();
    withHighlightApi();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("lights only the quoted passage, not the whole row", () => {
    renderTranscript(quotedStack(), {
      scrollRequest: { messageId: "source-a", nonce: 1, quote: "Alpha source" },
    });
    expect(passage()).toEqual(["Alpha source"]);
    expect(rowFlashes("source-a")).toBe(0);
    expect(animate).toHaveBeenCalledOnce();
    expect(animate.mock.contexts[0]).toBe(
      sourceRow("source-a").querySelector("[data-quote-message-id]"),
    );
    expect(sourceRow("source-a").querySelector("mark")).toBeNull();
    expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it("lights a passage in the words of a reply, never in the quotes in its bubble", () => {
    const { props } = renderTranscript(quotedStack());
    act(() =>
      root.render(
        <Transcript {...props} scrollRequest={{ messageId: "reply", nonce: 1, quote: "these" }} />,
      ),
    );
    expect(passage()).toEqual(["these"]);
    expect(rowFlashes("reply")).toBe(0);

    // The bubble shows "Alpha source" in a well, but the reply never said it.
    act(() =>
      root.render(
        <Transcript
          {...props}
          scrollRequest={{ messageId: "reply", nonce: 2, quote: "Alpha source" }}
        />,
      ),
    );
    expect(rowFlashes("reply")).toBe(1);
  });

  it("flashes the whole row when the passage is no longer in the message", () => {
    renderTranscript(quotedStack(), {
      scrollRequest: { messageId: "source-a", nonce: 1, quote: "text the message never had" },
    });
    expect(registry.size).toBe(0);
    expect(rowFlashes("source-a")).toBe(1);
    expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it("clears the passage when another jump starts", () => {
    const { props } = renderTranscript(quotedStack(), {
      scrollRequest: { messageId: "source-a", nonce: 1, quote: "Alpha source" },
    });
    expect(passage()).toEqual(["Alpha source"]);
    // A whole-message jump elsewhere replaces it with a row flash.
    act(() =>
      root.render(<Transcript {...props} scrollRequest={{ messageId: "source-b", nonce: 2 }} />),
    );
    expect(registry.has("rk-quote-jump")).toBe(false);
    expect(rowFlashes("source-b")).toBe(1);
    // And a new quote jump swaps the passage.
    act(() =>
      root.render(
        <Transcript
          {...props}
          scrollRequest={{ messageId: "source-b", nonce: 3, quote: "Bravo source" }}
        />,
      ),
    );
    expect(passage()).toEqual(["Bravo source"]);
    expect(sourceRow("source-a").querySelector("[data-quote-jump]")).toBeNull();
  });
});
