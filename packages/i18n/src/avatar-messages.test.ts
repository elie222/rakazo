import { describe, expect, it } from "vitest";
import { avatarMessage } from "./avatar-messages";

describe("avatarMessage", () => {
  it("falls back to the default avatar message for Object.prototype keys", () => {
    const fallback = { id: "Avatar", message: "Avatar" };

    expect(avatarMessage("toString")).toEqual(fallback);
    expect(avatarMessage("constructor")).toEqual(fallback);
    expect(avatarMessage("toString", "hat")).toEqual(fallback);
    expect(avatarMessage("constructor", "prop")).toEqual(fallback);
  });
});
