import type { ThreadMessage } from "@rakazo/contracts";
import { expectLinearTime } from "@rakazo/contracts/test-timing";
import { describe, expect, it } from "vitest";
import {
  copyableMessagesText,
  copyableMessageText,
  findShownText,
  selectableMessageText,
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

describe("findShownText", () => {
  const finds = (block: unknown, query: string, role = "bot") =>
    Boolean(findShownText({ role, blocks: [block] as ThreadMessage["blocks"] }, query));
  const text = (value: string) => ({ kind: "text", text: value });

  it("follows a question card from open to answered or dismissed", () => {
    const options = [
      { id: "a", letter: "A", label: "Sunny bed" },
      { id: "b", letter: "B", label: "Shady bed" },
    ];
    const card = { kind: "choice", question: "Which bed?", options };
    for (const query of ["which bed?", "sunny", "shady"]) expect(finds(card, query)).toBe(true);
    expect(finds({ ...card, answerId: "b" }, "sunny")).toBe(false);
    expect(finds({ ...card, answerId: "dismissed" }, "which bed?")).toBe(false);
  });

  it("gives an ask its question and answers, but no secret and no agent import", () => {
    const actions = [
      { id: "yes", label: "Go ahead" },
      { id: "import-agent", label: "Import" },
    ];
    const secret = { kind: "ask", text: "Password needed", input: "secret", detail: "Stored" };
    expect(finds({ kind: "ask", text: "Shall I book?", actions }, "go ahead")).toBe(true);
    expect(finds(secret, "password")).toBe(true);
    expect(finds(secret, "stored")).toBe(false);
  });

  it.each([
    ["Read [the timetable](https://a.example.test/walrus) now", "read the timetable now", "walrus"],
    ["Look ![an axolotl](https://a.example.test/a.png) here", "look here", "axolotl"],
    ["Ask [Kestrel](bot:hidden-id) about it", "ask kestrel about it", "hidden-id"],
    ["Open https://a.example.test/plan?key=walrus", "a.example.test/plan", "walrus"],
    ["| North | Leeks |\n| - | - |\n| South | Peas |", "north leeks south", "north, leeks"],
    [
      "Use Map<string, number> and `a < b && **c**`",
      "map<string, number> and a < b && **c**",
      "`a",
    ],
  ])("finds what is drawn of %j and nothing else", (markdown, drawn, hidden) => {
    expect(finds(text(markdown), drawn)).toBe(true);
    expect(finds(text(markdown), hidden)).toBe(false);
  });

  it("finds a person's words formatted and as typed, but not the address behind a link", () => {
    for (const [typed, queries] of [
      ["Use an Array<string> in C:\\garden\\_new", ["array<string>", "c:\\garden\\_new"]],
      ["Keep **the big** rake", ["keep the big rake", "**the big**"]],
      ["See [the plan](https://a.example.test/walrus)", ["see the plan (a.example.test)"]],
    ] as const)
      for (const query of queries) expect(finds(text(typed), query, "user"), query).toBe(true);
    expect(finds(text("See [the plan](https://a.example.test/walrus)"), "walrus", "user")).toBe(
      false,
    );
  });

  it("joins an accent stored apart from its letter", () => {
    expect(finds(text("Mu\u0308nchen"), "m\u00fcnchen")).toBe(true);
  });

  it.each([
    ["a table", "| a | b |\n| - | - |\n", "| c | d |\n"],
    ["marks inside words", "", "a*b*c "],
    ["quotes in quotes", "", ">"],
  ])("reads a long message of %s in one pass", (_name, head, part) => {
    const long = text(`${head}${part.repeat(95_000 / part.length)} walrus`);
    for (const role of ["bot", "user"])
      expectLinearTime(() => expect(finds(long, "walrus", role)).toBe(true));
  });

  it("reads thousands of mixed accents on one letter in one pass", () => {
    const long = text(`walrus a${"\u0301\u0327".repeat(120_000)}`);
    for (const role of ["bot", "user"])
      expectLinearTime(() => expect(finds(long, "walrus \u00e1", role)).toBe(true));
  });

  it.each([
    ["one accent", "Mu\u0308nchen", "m\u00fcnchen"],
    ["two accents in either order", "vie\u0323\u0302t", "vie\u0302\u0323t"],
    ["Korean letters", "\u1112\u1161\u11ab\u1100\u116e\u11a8", "\ud55c\uad6d"],
    [
      "more accents than one letter takes",
      `e${"\u0301".repeat(80)}nd`,
      `\u00e9${"\u0301".repeat(79)}nd`,
    ],
  ])("finds %s stored apart or together, whichever way it is typed", (_name, apart, together) => {
    expect(finds(text(apart), together)).toBe(true);
    expect(finds(text(together), apart)).toBe(true);
  });

  it("keeps the signs in code that a stopped answer leaves open", () => {
    const stopped = text("Run **this**:\n```py\ndef __init__(self, *args):");
    expect(finds(stopped, "run this: def __init__(self, *args)")).toBe(true);
  });
});
