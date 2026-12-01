import { describe, expect, it } from "vitest";
import { approvalCardExpires, unattendedApprovalExpireAfterMs } from "./approval-card-expiry.js";

describe("approvalCardExpires", () => {
  it.each([
    ["routine", true],
    ["webhook", true],
    ["bot_message", true],
    ["spawn", true],
    ["tickets", true],
    ["user", false],
    ["messaging", false],
    ["follow_up", false],
  ])("expires a card from a %s run: %s", (trigger, expected) => {
    expect(approvalCardExpires(trigger)).toBe(expected);
  });
});

describe("unattendedApprovalExpireAfterMs", () => {
  it("uses the deployment's span when it is a usable one", () => {
    expect(unattendedApprovalExpireAfterMs("7200000")).toBe(7_200_000);
    expect(unattendedApprovalExpireAfterMs(" 60000 ")).toBe(60_000);
    expect(unattendedApprovalExpireAfterMs("2592000000")).toBe(2_592_000_000);
  });

  it("keeps 30 minutes for a blank, unreadable or out-of-range value", () => {
    for (const raw of [undefined, "", "   ", "soon", "0", "-1000", "59999", "2592000001"]) {
      expect(unattendedApprovalExpireAfterMs(raw), String(raw)).toBe(30 * 60 * 1000);
    }
  });
});
