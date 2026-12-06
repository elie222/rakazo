import { describe, expect, it } from "vitest";
import { chatMutedByDefault, mutedFor, ownerHearsChat } from "./thread-reads.js";

describe("a chat's mute", () => {
  it("follows the bot's own switch until the member chooses", () => {
    expect(chatMutedByDefault({ notifyOnFinish: false })).toBe(true);
    expect(chatMutedByDefault({ notifyOnFinish: true })).toBe(false);
    expect(chatMutedByDefault(null)).toBe(false);
    expect(mutedFor({ reads: [] }, { notifyOnFinish: false })).toBe(true);
    expect(mutedFor({ reads: [{ muted: false }] }, { notifyOnFinish: false })).toBe(false);
    expect(mutedFor({ reads: [{ muted: true }] }, { notifyOnFinish: true })).toBe(true);
    // A group has no bot setting to follow, so it is muted only when the member chooses, even
    // when the bot that answers in it is silent.
    expect(mutedFor({ reads: [] })).toBe(false);
    expect(mutedFor({ groupId: "group-1", reads: [] }, { notifyOnFinish: false })).toBe(false);
  });

  it("hears the owner's own run unless the chat is silent by its bot's switch", () => {
    // An explicit mute still lets the owner's question, takeover or failure through.
    expect(ownerHearsChat(true, true)).toBe(true);
    expect(ownerHearsChat(false, true)).toBe(true);
    expect(ownerHearsChat(null, true)).toBe(false);
    expect(ownerHearsChat(undefined, false)).toBe(true);
  });
});
