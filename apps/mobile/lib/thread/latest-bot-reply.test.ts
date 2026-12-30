import { describe, expect, it } from "vitest";
import { latestBotReplyMessageId, shouldShowQuickReactionButton } from "./latest-bot-reply";

describe("latest bot reply quick reaction helpers", () => {
  it("picks the newest settled bot reply and skips streaming/event rows", () => {
    const messages = [
      { id: "m1", role: "user", blocks: [{ kind: "text" }] },
      { id: "m2", role: "bot", blocks: [{ kind: "text" }] },
      { id: "m3", role: "bot", blocks: [{ kind: "bot_message_sent" }] },
      { id: "m4", role: "bot", blocks: [{ kind: "meta" }] },
      { id: "progress:run-1", role: "bot", blocks: [{ kind: "progress" }] },
    ];
    expect(latestBotReplyMessageId(messages)).toBe("m2");
  });

  it("returns null when no settled bot reply exists", () => {
    expect(
      latestBotReplyMessageId([
        { id: "m1", role: "user", blocks: [{ kind: "text" }] },
        { id: "m2", role: "bot", blocks: [] },
      ]),
    ).toBeNull();
  });

  it("shows the quick reaction button only on the latest reply when editable and not selecting", () => {
    expect(shouldShowQuickReactionButton({ messageId: "m2", latestReplyId: "m2" })).toBe(true);
    expect(shouldShowQuickReactionButton({ messageId: "m1", latestReplyId: "m2" })).toBe(false);
    expect(
      shouldShowQuickReactionButton({ messageId: "m2", latestReplyId: "m2", readOnly: true }),
    ).toBe(false);
    expect(
      shouldShowQuickReactionButton({ messageId: "m2", latestReplyId: "m2", selecting: true }),
    ).toBe(false);
  });
});
