import type { ThreadMessage } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { chatExportFileName, chatMarkdown } from "./chat-export.js";

const message = (fields: Partial<ThreadMessage>): ThreadMessage =>
  ({
    id: "m",
    threadId: "t",
    seq: 1,
    role: "user",
    blocks: [],
    createdAt: "2026-12-05T14:03:09.000Z",
    ...fields,
  }) as ThreadMessage;

describe("chat export", () => {
  it("writes each message's sender, time, text and files, leaving out activity and receipts", () => {
    const markdown = chatMarkdown(
      "Launch\n# team",
      [
        message({
          author: { id: "u", name: "Ada" },
          blocks: [
            { kind: "text", text: "Plan Friday" },
            { kind: "file", artifactId: "a", name: "brief.pdf" } as ThreadMessage["blocks"][number],
          ],
        }),
        message({ role: "bot", botId: "b", blocks: [{ kind: "steps", steps: [] }] as never }),
        message({ blocks: [{ kind: "bot_message_sent", text: "hi" }] as never }),
        message({ role: "bot", botId: "b", blocks: [{ kind: "text", text: "On it." }] }),
      ],
      (botId) => (botId === "b" ? "Chief" : undefined),
    );
    expect(markdown).toBe(
      [
        "# Launch # team",
        "**Ada** · 2026-12-05 14:03 UTC",
        "Plan Friday",
        "- brief.pdf",
        "**Chief** · 2026-12-05 14:03 UTC",
        "On it.\n",
      ].join("\n\n"),
    );
  });

  const blocksMarkdown = (blocks: unknown[]) =>
    chatMarkdown(
      "Chat",
      [message({ role: "bot", botId: "b", blocks: blocks as never })],
      () => "Chief",
    )
      .split("\n\n")
      .slice(2)
      .join("\n\n")
      .trim();

  it("writes a question with the option the person chose, and one still open", () => {
    const actions = [
      { id: "basic", label: "Basic" },
      { id: "pro", label: "Pro" },
    ];
    expect(
      blocksMarkdown([
        { kind: "ask", text: "Which plan?", actions, status: "answered", answer: "pro" },
        { kind: "ask", text: "Which month?", actions },
        { kind: "ask", text: "Which day?", status: "answered", answer: "Friday" },
        // A kind this release does not know is skipped, not a failed export.
        { kind: "retired_card", text: "Old note" },
      ]),
    ).toBe(
      [
        "Which plan?",
        "- [ ] A. Basic\n- [x] B. Pro",
        "Which month?",
        "- [ ] A. Basic\n- [ ] B. Pro",
        "Which day?",
        "> Friday",
      ].join("\n\n"),
    );
  });

  it("writes a choice's outcome and a routine change, leaving out a dismissed choice", () => {
    const options = [
      { id: "a", letter: "A", label: "Email" },
      { id: "b", letter: "B", label: "Calendar" },
    ];
    expect(
      blocksMarkdown([
        { kind: "choice", question: "Where first?", options, answerId: "b" },
        { kind: "choice", question: "Where next?", options, answerId: "_dismissed" },
        { kind: "routine_event", change: "disabled", name: "Daily digest" },
      ]),
    ).toBe(
      ["Where first?", "- [ ] A. Email\n- [x] B. Calendar", "↻ **Daily digest** ⏸"].join("\n\n"),
    );
  });

  it("writes a card's lines and products with price and store", () => {
    expect(
      blocksMarkdown([
        { kind: "card", lines: [{ k: "Flight", v: "LH 400" }] },
        {
          kind: "products",
          items: [
            {
              title: "Desk lamp",
              images: ["https://shop.test/a.jpg"],
              price: "$40",
              store: "Lumen",
            },
          ],
        },
      ]),
    ).toBe(["✓ **Flight** → LH 400", "- Desk lamp: $40 (Lumen)"].join("\n\n"));
  });

  it("writes what a secret card asks for and never its value", () => {
    const markdown = blocksMarkdown([
      {
        kind: "ask",
        text: "Paste your API key",
        input: "secret",
        status: "answered",
        answer: "sk-123",
      },
    ]);
    expect(markdown).toBe("🔒 Paste your API key ✓");
  });

  it("writes cards a newer message closed as closed, not as denied or answered", () => {
    const actions = [
      { id: "allow", label: "Allow once" },
      { id: "deny", label: "Deny" },
    ];
    expect(
      blocksMarkdown([
        {
          kind: "ask",
          text: "Send it?",
          approvalEffectId: "e1",
          actions,
          status: "answered",
          answer: "deny",
          superseded: true,
        },
        { kind: "ask", text: "Which site?", status: "answered", answer: "", superseded: true },
        { kind: "ask", text: "Sign in", input: "secret", status: "answered", superseded: true },
      ]),
    ).toBe(["~~Send it?~~", "~~Which site?~~", "🔒 Sign in ✕"].join("\n\n"));
  });

  it("names the file after the chat in any script", () => {
    expect(chatExportFileName("José's Chat")).toBe("josé-s-chat-chat.md");
    expect(chatExportFileName("🙂")).toBe("chat.md");
  });
});
