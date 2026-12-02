// @vitest-environment jsdom
import type { ThreadMessage } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rpc } from "../../../lib/query/rpc";
import { ComposerReplyPreview, ReplyLine, TimeSeparator, UnreadDivider } from "./chat-context";

vi.mock("../../../lib/query/rpc", () => ({ rpc: { artifacts: { get: vi.fn() } } }));

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw(strings, ...values),
  }),
}));
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
const message: ThreadMessage = {
  id: "reply",
  threadId: "thread",
  seq: 1,
  role: "user",
  createdAt: new Date().toISOString(),
  blocks: [{ kind: "text", text: "A reply" }],
  replyToMessageId: "parent",
  replyPreview: { role: "bot", botId: "bot", text: "First line\nSecond line" },
};
/** What each quote well of a sent reply shows, in order. */
const cardList = () =>
  [...container.querySelectorAll('[data-testid="reply-quote-wells"] > li')].map((card) => ({
    text:
      card.querySelector('[data-testid="quote-jump"], [data-testid="quote-card-text"]')
        ?.textContent ?? null,
    comment: card.querySelector('[data-testid="reply-quote-comment"]')?.textContent ?? null,
    clickable: card.querySelector("button") !== null,
  }));
it("renders an unselectable semantic separator", () => {
  act(() =>
    root.render(
      <TimeSeparator createdAt={new Date(2026, 9, 6, 16, 5).toISOString()} locale="en-US" />,
    ),
  );
  expect(container.querySelector("h3")?.textContent).toContain("4:05 PM");
  expect(container.querySelector("h3")?.className).toContain("select-none");
});
it("marks new messages with a visible New and a spoken New messages", () => {
  act(() => root.render(<UnreadDivider />));
  const divider = container.querySelector('[data-testid="unread-divider"]');
  expect(divider?.querySelector('[aria-hidden="true"]:not(.h-px)')?.textContent).toBe("New");
  expect(divider?.querySelector(".sr-only")?.textContent).toBe("New messages");
  expect(divider?.className).toContain("select-none");
  const label = divider?.querySelector(".sr-only")?.parentElement;
  expect(label?.className).toContain("text-unread");
  expect(label?.className).not.toContain("opacity-50");
  for (const line of divider?.querySelectorAll(".h-px") ?? [])
    expect(line.className).toContain("bg-unread");
});
it("avoids extra top spacing after a time separator", () => {
  act(() => root.render(<UnreadDivider afterSeparator />));
  expect(container.querySelector('[data-testid="unread-divider"]')?.className).toContain("pt-0");
});
it("shows a compact composer quote and dismisses it", () => {
  const onDismiss = vi.fn();
  act(() =>
    root.render(
      <ComposerReplyPreview
        author="Helper"
        text={"First line\nSecond line"}
        onDismiss={onDismiss}
      />,
    ),
  );
  expect(container.textContent).toBe("Helper: First line");
  act(() => container.querySelector("button")!.click());
  expect(onDismiss).toHaveBeenCalledOnce();
});
it("shows each quote as its own card and jumps to its message", () => {
  const onJump = vi.fn();
  act(() =>
    root.render(
      <ReplyLine
        message={{
          ...message,
          extraReplyQuotes: [
            { messageId: "second", role: "bot", botId: "bot-2", text: "Second\nspan" },
            { messageId: "third", role: "user", text: "Third span" },
          ],
        }}
        onJump={onJump}
      />,
    ),
  );
  expect(cardList()).toEqual([
    { text: "First line", comment: null, clickable: true },
    { text: "Second span", comment: null, clickable: true },
    { text: "Third span", comment: null, clickable: true },
  ]);
  act(() => container.querySelectorAll<HTMLButtonElement>("li > button")[2]!.click());
  expect(onJump).toHaveBeenCalledWith("third", "Third span");
});
it("navigates a one-line authoritative quote without a loaded parent", () => {
  const onJump = vi.fn();
  act(() => root.render(<ReplyLine message={message} onJump={onJump} />));
  expect(cardList()).toEqual([{ text: "First line", comment: null, clickable: true }]);
  act(() => container.querySelector("button")!.click());
  expect(onJump).toHaveBeenCalledWith("parent");
});
it("keeps a picked first-line passage when its preview matches", () => {
  const onJump = vi.fn();
  act(() =>
    root.render(
      <ReplyLine
        message={{
          ...message,
          blocks: [],
          replyQuote: "First line",
          replyPreview: { role: "bot", botId: "bot", text: "First line" },
        }}
        onJump={onJump}
      />,
    ),
  );
  act(() => container.querySelector("button")!.click());
  expect(onJump).toHaveBeenCalledExactlyOnceWith("parent", "First line");
});

it("hands the selected passage to the jump for a quote, and none for a whole-message reply", () => {
  const onJump = vi.fn();
  act(() =>
    root.render(
      <ReplyLine message={{ ...message, replyQuote: "First line\nwith more" }} onJump={onJump} />,
    ),
  );
  act(() => container.querySelector("button")!.click());
  expect(onJump).toHaveBeenCalledExactlyOnceWith("parent", "First line\nwith more");
  onJump.mockClear();
  // The server saves a whole-message reply's preview as its quote.
  act(() =>
    root.render(
      <ReplyLine message={{ ...message, replyQuote: "First line\nSecond line" }} onJump={onJump} />,
    ),
  );
  act(() => container.querySelector("button")!.click());
  expect(onJump).toHaveBeenCalledExactlyOnceWith("parent");
});
it("renders a deleted target as static unavailable text", () => {
  act(() =>
    root.render(
      <ReplyLine
        message={{
          ...message,
          replyToMessageId: undefined,
          replyQuote: "Old text",
          replyPreview: null,
        }}
      />,
    ),
  );
  expect(container.textContent).toBe("Original message unavailable");
  expect(container.querySelector("button")).toBeNull();
  expect(cardList()).toHaveLength(1);
});
it("keeps the stacked quotes of a reply whose first target was deleted", () => {
  const onJump = vi.fn();
  act(() =>
    root.render(
      <ReplyLine
        message={{
          ...message,
          replyToMessageId: undefined,
          replyQuote: "Old text",
          replyPreview: null,
          extraReplyQuotes: [{ messageId: "second", role: "user", text: "Still here" }],
        }}
        onJump={onJump}
      />,
    ),
  );
  expect(container.querySelector('[data-testid="reply-parent-preview"]')?.textContent).toBe(
    "Original message unavailable",
  );
  const buttons = container.querySelectorAll<HTMLButtonElement>("li > button");
  expect(buttons).toHaveLength(1);
  expect(cardList().map((card) => card.text)).toEqual([
    "Original message unavailable",
    "Still here",
  ]);
  act(() => buttons[0]!.click());
  expect(onJump).toHaveBeenCalledWith("second", "Still here");
});

const comments = () =>
  [...container.querySelectorAll('[data-testid="reply-quote-comment"]')].map(
    (comment) => comment.textContent,
  );
it("shows the comment under the quote in its own well", () => {
  act(() =>
    root.render(
      <ReplyLine
        message={{
          ...message,
          replyQuote: "First span",
          replyQuoteComment: "why the first",
          extraReplyQuotes: [
            { messageId: "second", role: "user", text: "Second span", comment: "and the second" },
            { messageId: "third", role: "user", text: "Third span" },
          ],
        }}
      />,
    ),
  );
  expect(comments()).toEqual(["why the first", "and the second"]);
  expect(cardList()).toEqual([
    { text: "First span", comment: "why the first", clickable: true },
    { text: "Second span", comment: "and the second", clickable: true },
    { text: "Third span", comment: null, clickable: true },
  ]);
  // The comment belongs to its quote's well, not a separate row.
  const first = container.querySelector('[data-testid="reply-parent-preview"]')!.closest("li")!;
  expect(first.querySelector('[data-testid="reply-quote-comment"]')).not.toBeNull();
});
it("keeps the quotes and comments of a reply that lost its first quote and target entirely", () => {
  act(() =>
    root.render(
      <ReplyLine
        message={{
          ...message,
          replyToMessageId: undefined,
          replyQuote: undefined,
          replyPreview: undefined,
          extraReplyQuotes: [
            { messageId: "second", role: "user", text: "Kept", comment: "kept too" },
          ],
        }}
      />,
    ),
  );
  expect(container.querySelectorAll('[data-testid="reply-extra-preview"]')).toHaveLength(1);
  expect(comments()).toEqual(["kept too"]);
});

it("dismisses a composer reply with Escape, but not the Escape that ends an IME composition", () => {
  const onDismiss = vi.fn();
  act(() =>
    root.render(<ComposerReplyPreview author="Helper" text="Quote" onDismiss={onDismiss} />),
  );
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    const event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, ...composition });
    act(() => window.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
  }
  expect(onDismiss).not.toHaveBeenCalled();
  act(() =>
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })),
  );
  expect(onDismiss).toHaveBeenCalledOnce();
});

it("keeps internal peer receipt replies out of the transcript", () => {
  act(() =>
    root.render(
      <ReplyLine
        message={{
          ...message,
          blocks: [
            {
              kind: "bot_message_received",
              fromBotId: "peer",
              fromBotName: "Researcher",
              text: "peer response",
              hop: 1,
            },
          ],
          replyPreview: { role: "bot", botId: "bot", text: "peer-exchange-alpha" },
        }}
      />,
    ),
  );
  expect(container.textContent).toBe("");
});

const photo = { kind: "image" as const, artifactId: "photo", mimeType: "image/png", name: "" };
it.each([
  [photo, "", "Photo", true],
  [photo, "Caption", "Caption", true],
  [
    { ...photo, kind: "file" as const, name: "notes.txt", mimeType: "text/plain" },
    "",
    "notes.txt",
    false,
  ],
])(
  "renders attachment labels and authenticated thumbnails in both reply views",
  async (attachment, text, label, image) => {
    vi.mocked(rpc.artifacts.get).mockResolvedValue({
      contentBase64: "AA==",
      mimeType: "image/png",
    } as never);
    vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:photo"), revokeObjectURL: vi.fn() });
    await act(async () =>
      root.render(
        <ComposerReplyPreview
          author="You"
          text={text}
          attachment={attachment}
          target={{ groupId: "group" }}
          onDismiss={vi.fn()}
        />,
      ),
    );
    expect(container.textContent).toContain(`You: ${label}`);
    expect(container.querySelector("img")?.getAttribute("src") ?? null).toBe(
      image ? "blob:photo" : null,
    );
    await act(async () =>
      root.render(
        <ReplyLine
          message={{ ...message, replyPreview: { role: "user", text, attachment } }}
          target={{ botId: "bot" }}
        />,
      ),
    );
    expect(cardList()).toEqual([{ text: label, comment: null, clickable: true }]);
    expect(container.querySelector("img")?.getAttribute("src") ?? null).toBe(
      image ? "blob:photo" : null,
    );
    if (image)
      expect(rpc.artifacts.get).toHaveBeenCalledWith({ botId: "bot", artifactId: "photo" });
  },
);
it("keeps image labels when fetching fails", async () => {
  vi.mocked(rpc.artifacts.get).mockRejectedValue(new Error("unavailable"));
  await act(async () =>
    root.render(
      <ReplyLine
        message={{ ...message, replyPreview: { role: "user", text: "", attachment: photo } }}
        target={{ botId: "bot" }}
      />,
    ),
  );
  expect(cardList().map((card) => card.text)).toEqual(["Photo"]);
  expect(container.querySelector("img")).toBeNull();
});

it("prefers a selected excerpt over the photo caption in the composer", () => {
  act(() =>
    root.render(
      <ComposerReplyPreview
        author="You"
        quote={"selected\ntext"}
        text="Caption"
        attachment={photo}
        onDismiss={vi.fn()}
      />,
    ),
  );
  expect(container.textContent).toBe("You: selected text");
});

it("defers transcript thumbnails until near the viewport while the composer loads immediately", async () => {
  vi.mocked(rpc.artifacts.get)
    .mockClear()
    .mockResolvedValue({
      contentBase64: "AA==",
      mimeType: "image/png",
    } as never);
  vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:photo"), revokeObjectURL: vi.fn() });
  let onIntersection!: IntersectionObserverCallback;
  const observe = vi.fn();
  const disconnect = vi.fn();
  const observer = vi.fn(
    class {
      constructor(callback: IntersectionObserverCallback) {
        onIntersection = callback;
      }
      observe = observe;
      disconnect = disconnect;
    },
  );
  vi.stubGlobal("IntersectionObserver", observer);
  await act(async () =>
    root.render(
      <ReplyLine
        message={{ ...message, replyPreview: { role: "user", text: "", attachment: photo } }}
        target={{ botId: "bot" }}
      />,
    ),
  );
  expect(rpc.artifacts.get).not.toHaveBeenCalled();
  expect(observer).toHaveBeenCalledWith(expect.any(Function), { rootMargin: "320px" });
  expect(observe).toHaveBeenCalledOnce();
  act(() =>
    onIntersection(
      [{ isIntersecting: false }] as IntersectionObserverEntry[],
      {} as IntersectionObserver,
    ),
  );
  expect(rpc.artifacts.get).not.toHaveBeenCalled();
  await act(async () =>
    onIntersection(
      [{ isIntersecting: true }] as IntersectionObserverEntry[],
      {} as IntersectionObserver,
    ),
  );
  expect(rpc.artifacts.get).toHaveBeenCalledOnce();
  expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:photo");
  expect(disconnect).toHaveBeenCalled();
  vi.mocked(rpc.artifacts.get).mockClear();
  observer.mockClear();
  await act(async () =>
    root.render(
      <ComposerReplyPreview
        author="You"
        text=""
        attachment={photo}
        target={{ groupId: "group" }}
        onDismiss={vi.fn()}
      />,
    ),
  );
  expect(rpc.artifacts.get).toHaveBeenCalledOnce();
  expect(observer).not.toHaveBeenCalled();
});
it("shows no quote on a message sent from an open page, even with its card not loaded", () => {
  const card = { role: "bot" as const, botId: "bot", text: "Q3 plan", page: true as const };
  act(() => root.render(<ReplyLine message={{ ...message, replyPreview: card }} />));
  expect(container.textContent).toBe("");
  // A reply picked on the card in the chat keeps its quote.
  act(() =>
    root.render(<ReplyLine message={{ ...message, replyPreview: card, replyQuote: "Q3 plan" }} />),
  );
  expect(container.textContent).toContain("Q3 plan");
});

describe("quote wells in a sent reply", () => {
  const quoted = {
    ...message,
    replyQuote: "Churn fell to 1.8 percent",
    replyQuoteComment: "is this the headline?",
    extraReplyQuotes: [
      { messageId: "second", role: "user" as const, text: "Second span", comment: "and this" },
    ],
  };
  const render = (props: Partial<Parameters<typeof ReplyLine>[0]> = {}) =>
    act(() => root.render(<ReplyLine message={quoted} onJump={vi.fn()} {...props} />));
  const wells = () => [
    ...container.querySelectorAll<HTMLElement>('[data-testid="reply-quote-wells"] > li'),
  ];

  it("stacks every quote as a well, in order, with nothing to fold or expand", () => {
    const many = Array.from({ length: 8 }, (_, index) => ({
      messageId: `m-${index}`,
      role: "user" as const,
      text: `Quote ${index}`,
    }));
    render({ message: { ...quoted, extraReplyQuotes: many } });

    const list = container.querySelector<HTMLElement>('[data-testid="reply-quote-wells"]')!;
    expect(list.tagName).toBe("UL");
    expect(list.className).toContain("flex-col");
    expect(list.className).not.toContain("overflow-x-auto");
    expect(wells()).toHaveLength(9);
    expect(
      wells().map((well) => well.querySelector('[data-testid="quote-jump"]')?.textContent),
    ).toEqual(["Churn fell to 1.8 percent", ...many.map((quote) => quote.text)]);
    expect(container.textContent).not.toMatch(/See all|Show all|Fold/);
    expect(container.querySelector("svg")).toBeNull();
  });

  it("quotes the words on one line, in curly quotes, and the reply under them", () => {
    render();

    const [first, second] = wells();
    const words = first!.querySelector('[data-testid="quote-jump"]')!;
    expect(words.textContent).toBe("Churn fell to 1.8 percent");
    expect(words.parentElement!.textContent).toBe("Churn fell to 1.8 percent");
    const reply = first!.querySelector('[data-testid="reply-quote-comment"]')!;
    expect(reply.textContent).toBe("is this the headline?");
    expect(second!.querySelector('[data-testid="reply-quote-comment"]')?.textContent).toBe(
      "and this",
    );
    expect(container.textContent).not.toContain("With reply");
  });

  it("jumps from the quoted words with a name that says where to", () => {
    const onJump = vi.fn();
    render({ onJump });

    const buttons = container.querySelectorAll<HTMLButtonElement>("li > button");
    expect(buttons[0]!.getAttribute("aria-label")).toBe(
      "Jump to original message: Churn fell to 1.8 percent",
    );
    expect(buttons[0]!.dataset.testid).toBe("reply-parent-preview");
    expect(buttons[1]!.dataset.testid).toBe("reply-extra-preview");
    act(() => buttons[1]!.click());
    expect(onJump).toHaveBeenCalledExactlyOnceWith("second", "Second span");
    act(() => buttons[0]!.click());
    expect(onJump).toHaveBeenLastCalledWith("parent", "Churn fell to 1.8 percent");
  });
});

it("names who said each quoted passage, the first from its reply and the rest from their own role", () => {
  act(() =>
    root.render(
      <ReplyLine
        message={{
          ...message,
          replyQuote: "First line",
          extraReplyQuotes: [{ messageId: "other", role: "bot", botId: "bot-2", text: "More" }],
        }}
        author="Ada"
        authorOf={(quote) => (quote.botId === "bot-2" ? "Helper" : "?")}
      />,
    ),
  );
  expect(container.querySelector('[data-testid="reply-parent-preview"]')?.textContent).toBe(
    "Ada: First line",
  );
  expect(container.querySelector('[data-testid="reply-extra-preview"]')?.textContent).toBe(
    "Helper: More",
  );
});
