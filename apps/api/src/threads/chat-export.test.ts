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

  it("names the file after the chat in any script", () => {
    expect(chatExportFileName("José's Chat")).toBe("josé-s-chat-chat.md");
    expect(chatExportFileName("🙂")).toBe("chat.md");
  });
});
