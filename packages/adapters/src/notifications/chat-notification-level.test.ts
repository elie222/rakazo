import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHAT_NOTIFICATION_LEVEL,
  parseChatNotificationLevel,
  shouldNotifyChatMessage,
} from "./chat-notification-level.js";

describe("parseChatNotificationLevel", () => {
  it("defaults unset or blank values to all", () => {
    expect(parseChatNotificationLevel(undefined)).toBe(DEFAULT_CHAT_NOTIFICATION_LEVEL);
    expect(parseChatNotificationLevel(null)).toBe("all");
    expect(parseChatNotificationLevel("  ")).toBe("all");
  });

  it("parses valid levels case-insensitively and rejects unknown values", () => {
    expect(parseChatNotificationLevel("mentions")).toBe("mentions");
    expect(parseChatNotificationLevel(" NONE ")).toBe("none");
    expect(() => parseChatNotificationLevel("urgent")).toThrow(/Invalid chat notification level/);
  });
});

describe("shouldNotifyChatMessage", () => {
  const base = {
    isSelf: false,
    isMentioned: false,
    isReplyToUser: false,
    isDirectChat: false,
  };

  it("never notifies for self-authored messages", () => {
    expect(
      shouldNotifyChatMessage({ ...base, level: "all", isSelf: true, isMentioned: true }),
    ).toBe(false);
  });

  it("handles all, none, and mentions levels", () => {
    expect(shouldNotifyChatMessage({ ...base, level: "all" })).toBe(true);
    expect(
      shouldNotifyChatMessage({ ...base, level: "none", isMentioned: true, isReplyToUser: true }),
    ).toBe(false);
    expect(shouldNotifyChatMessage({ ...base, level: "mentions" })).toBe(false);
    expect(shouldNotifyChatMessage({ ...base, level: "mentions", isMentioned: true })).toBe(true);
    expect(shouldNotifyChatMessage({ ...base, level: "mentions", isReplyToUser: true })).toBe(true);
    expect(shouldNotifyChatMessage({ ...base, level: "mentions", isDirectChat: true })).toBe(true);
  });
});
