import { describe, expect, it } from "vitest";
import { memberMuted } from "./member-mute";

describe("memberMuted", () => {
  it("follows the bot's switch until the member chooses", () => {
    expect(memberMuted({ notifyOnFinish: false })).toBe(true);
    expect(memberMuted({ notifyOnFinish: true })).toBe(false);
    expect(memberMuted({ muted: null, notifyOnFinish: false })).toBe(true);
    expect(memberMuted({ muted: false, notifyOnFinish: false })).toBe(false);
    expect(memberMuted({ muted: true, notifyOnFinish: true })).toBe(true);
    expect(memberMuted({})).toBe(false);
  });
});
