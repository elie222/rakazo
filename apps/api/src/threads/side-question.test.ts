import type { ThreadMessage } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { sideChatHistory } from "./side-question.js";

const message = (
  id: string,
  role: ThreadMessage["role"],
  text: string,
  botId?: string,
): ThreadMessage =>
  ({
    id,
    seq: Number(id),
    role,
    botId,
    blocks: [{ kind: "text", text }],
    createdAt: new Date(0).toISOString(),
  }) as ThreadMessage;

describe("sideChatHistory", () => {
  it("counts only this bot's replies as its own and keeps the newest text in budget", () => {
    const messages = [
      message("1", "user", "x".repeat(30_000)),
      message("2", "system", "Model changed"),
      message("3", "bot", "From another bot", "other"),
      message("4", "bot", "My reply", "bot"),
      message("5", "user", "Thanks"),
    ];
    const history = sideChatHistory(messages, "bot");
    expect(history.slice(1)).toEqual([
      { role: "user", content: "From another bot" },
      { role: "assistant", content: "My reply" },
      { role: "user", content: "Thanks" },
    ]);
    // The oldest message is cut to the per-message cap, not dropped.
    expect(history[0]).toEqual({ role: "user", content: "x".repeat(4_000) });
  });
});
