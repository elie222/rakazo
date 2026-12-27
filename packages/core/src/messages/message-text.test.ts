import type { ThreadMessage } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  copyableMessagesText,
  copyableMessageText,
  selectableMessageText,
  shownMessageText,
} from "./message-text.js";

function message(blocks: ThreadMessage["blocks"]): ThreadMessage {
  return { id: "m_1", threadId: "t_1", seq: 1, role: "bot", blocks, createdAt: "2026-08-29" };
}

describe("copyableMessageText", () => {
  it("joins text, progress, and ask blocks without chrome", () => {
    expect(
      copyableMessageText(
        message([
          { kind: "text", text: "first" },
          { kind: "progress", text: "working" },
          { kind: "ask", text: "question?" },
        ]),
      ),
    ).toBe("first\nworking\nquestion?");
  });

  it("copies a products card as its lines, keeping an emoji's joiners", () => {
    const blocks = [
      {
        kind: "products",
        items: [
          {
            title: "\u{1F469}\u200D\u{1F373} Chef\nknife",
            price: "$40",
            images: ["https://images.example.test/photo.png"],
          },
        ],
      },
    ] as ThreadMessage["blocks"];
    expect(copyableMessageText(message(blocks))).toBe("\u{1F469}\u200D\u{1F373} Chef knife: $40");
  });

  it("leaves out a block kind it does not know, as an older client does with a newer server's page", () => {
    // Clients read blocks without validating them, so a newer kind reaches this code as is.
    const page = { kind: "page", pageId: "page-1", version: 1, title: "Plan" };
    const blocks = [{ kind: "text", text: "Here it is" }, page] as ThreadMessage["blocks"];
    expect(copyableMessageText(message(blocks))).toBe("Here it is");
  });

  it("includes channel messages with their chat attribution", () => {
    expect(
      copyableMessageText(
        message([
          {
            kind: "channel_message",
            provider: "sendblue",
            transport: "RCS",
            channelId: "ch-1",
            fromAddress: "+15551234567",
            fromLabel: "Alice",
            text: "dinner at 7?",
            hop: 0,
          },
        ]),
      ),
    ).toBe("Alice (RCS): dinner at 7?");
  });

  it("falls back to the provider label for unknown transport values", () => {
    expect(
      copyableMessageText(
        message([
          {
            kind: "channel_message",
            provider: "sendblue",
            transport: "email",
            channelId: "ch-1",
            fromAddress: "+15551234567",
            fromLabel: "Alice",
            text: "hello",
          },
        ]),
      ),
    ).toBe("Alice (iMessage): hello");
  });

  it("leaves out card chrome between text and channel messages", () => {
    expect(
      copyableMessageText(
        message([
          { kind: "text", text: "Hello" },
          {
            kind: "channel_message",
            provider: "sendblue",
            transport: "SMS",
            channelId: "ch-1",
            fromAddress: "+15551234567",
            fromLabel: "Sender",
            text: "Reply",
          },
          { kind: "card", lines: [] },
        ]),
      ),
    ).toBe("Hello\nSender (SMS): Reply");
  });

  it("keeps leading whitespace for selection while copying trims it", () => {
    const indented = message([{ kind: "text", text: "    indented\nnext  " }]);
    expect(selectableMessageText(indented)).toBe("    indented\nnext  ");
    expect(copyableMessageText(indented)).toBe("indented\nnext");
  });
});

describe("copyableMessagesText", () => {
  it("joins messages in the order given with a blank line between them", () => {
    expect(
      copyableMessagesText([
        message([{ kind: "text", text: "first" }]),
        message([{ kind: "text", text: "  second\nline  " }]),
      ]),
    ).toBe("first\n\nsecond\nline");
  });

  it("skips a message with nothing to copy instead of leaving a gap", () => {
    const card = message([{ kind: "card", lines: [] }]);
    expect(
      copyableMessagesText([
        message([{ kind: "text", text: "a" }]),
        card,
        message([{ kind: "text", text: "   " }]),
        message([{ kind: "text", text: "b" }]),
      ]),
    ).toBe("a\n\nb");
    expect(copyableMessagesText([card])).toBe("");
    expect(copyableMessagesText([])).toBe("");
  });
});

describe("shownMessageText", () => {
  const shown = (block: unknown) => shownMessageText(message([block] as ThreadMessage["blocks"]));
  const options = [
    { id: "a", letter: "A", label: "Sunny bed" },
    { id: "b", letter: "B", label: "Shady bed" },
  ];

  it("follows a question card from open to answered or dismissed", () => {
    const card = { kind: "choice", question: "Which bed?", options };
    expect(shown(card)).toBe("Which bed?\nSunny bed\nShady bed");
    expect(shown({ ...card, answerId: "b" })).toBe("Which bed?\nShady bed");
    expect(shown({ ...card, answerId: "dismissed" })).toBe("");
  });

  it("gives an ask its question and answers, but no secret and no agent import", () => {
    const actions = [
      { id: "yes", label: "Go ahead" },
      { id: "import-agent", label: "Import" },
    ];
    expect(shown({ kind: "ask", text: "Shall I book?", actions })).toContain("Go ahead");
    expect(
      shown({
        kind: "ask",
        text: "Password needed",
        input: "secret",
        detail: "Stored for example",
      }),
    ).not.toContain("Stored");
  });

  it("leaves out product links and the text behind a source", () => {
    expect(
      shown({
        kind: "products",
        items: [{ title: "Trail shoe", href: "https://shop.example.test/sneaker", images: [] }],
      }),
    ).toBe("Trail shoe");
    expect(
      shown({ kind: "point_source", app: "Notes", role: "p", label: "List", text: "compass" }),
    ).toBe("Notes: List");
  });
});
