import type { ThreadMessage } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { chatExportFileName, chatMarkdown, exportChat } from "./chat-export.js";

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
  it("renders replies without loading their shared off-page parent", async () => {
    const rows = [1, 2].map((seq) => ({
      ...message({ id: String(seq), seq, blocks: [{ kind: "text", text: `reply ${seq}` }] }),
      runId: null,
      createdAt: new Date(0),
      replyToMessageId: "parent",
    }));
    const findMany = vi.fn(async ({ select }: { select?: Record<string, boolean> }) =>
      rows.map((row) =>
        select ? Object.fromEntries(Object.entries(row).filter(([key]) => select[key])) : row,
      ),
    );
    const prisma = {
      $queryRaw: async () => [
        { seq: 2, bytes: 60 },
        { seq: 1, bytes: 60 },
      ],
      message: { count: async () => 2, findMany },
    } as unknown as PrismaClient;
    const file = await exportChat(prisma, "space", {
      kind: "group",
      groupId: "g",
      threadId: "t",
      groupName: "Team",
      members: [],
      memberBotIds: [],
    });
    expect(file.markdown).toContain("reply 1");
    expect(file.markdown).toContain("reply 2");
    expect(findMany).toHaveBeenCalledTimes(1);
  });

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
        {
          kind: "ask",
          text: "Which plans?",
          actions,
          multiple: true,
          status: "answered",
          selectedIds: ["basic", "pro"],
          answer: "Basic, Pro, Plus",
          otherAnswer: "Plus",
        },
        { kind: "ask", text: "Which month?", actions },
        { kind: "ask", text: "Which day?", status: "answered", answer: "Friday" },
        // A kind this release does not know is skipped, not a failed export.
        { kind: "retired_card", text: "Old note" },
      ]),
    ).toBe(
      [
        "Which plan?",
        "- [ ] A. Basic\n- [x] B. Pro",
        "Which plans?",
        "- [x] A. Basic\n- [x] B. Pro",
        "> Plus",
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

  it.each([
    [{ count: 1, names: ["demo.webm"] }, "📎 ✕ demo.webm"],
    [{ count: 5, names: ["a.svg", "b.svg", "c.svg"] }, "📎 ✕ a.svg, b.svg, c.svg +2"],
    [{ names: [] }, "📎 ✕ ?"],
  ])("writes which of a coding agent's files are missing", (missingFiles, line) => {
    const card = { agentId: "a", title: "Fix", status: "finished", url: "https://example.test/a" };
    const blocks = [{ kind: "cloud_agent" as const, ...card, missingFiles }];
    const markdown = chatMarkdown(
      "Ada",
      [message({ role: "bot", blocks: blocks as ThreadMessage["blocks"] })],
      () => "Ada",
    );
    expect(markdown).toContain(`💻 **Fix** ✓\n\nhttps://example.test/a\n\n${line}\n`);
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

  it("names the file after the chat in any script", () => {
    expect(chatExportFileName("José's Chat")).toBe("josé-s-chat-chat.md");
    expect(chatExportFileName("🙂")).toBe("chat.md");
  });

  it("cuts a long chat name at a whole character with no trailing hyphen", () => {
    expect(chatExportFileName(`${"a".repeat(79)} b`)).toBe(`${"a".repeat(79)}-chat.md`);
    expect(chatExportFileName(`a${"𠀀".repeat(80)}`)).toBe(`a${"𠀀".repeat(39)}-chat.md`);
  });
});
