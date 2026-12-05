import { describe, expect, it } from "vitest";
import { readUsageRefusal } from "./read-usage.js";
import { READ_USAGE_OUTSIDE_ERROR } from "./read-usage.tool-definition.js";

describe("who may read usage", () => {
  const owner = { ownerStartedRun: true, messagingChannelRun: false };

  it("lets the owner's own chat read it", () => {
    expect(readUsageRefusal(owner, false)).toBeUndefined();
  });

  it("refuses a run a channel, webhook or another person started, before any steering", () => {
    expect(readUsageRefusal({ ...owner, messagingChannelRun: true }, false)).toBe(
      READ_USAGE_OUTSIDE_ERROR,
    );
    expect(readUsageRefusal({ ...owner, ownerStartedRun: false }, false)).toBe(
      READ_USAGE_OUTSIDE_ERROR,
    );
  });

  it("refuses once an outside message arrived mid-turn", () => {
    expect(readUsageRefusal(owner, true)).toBe(READ_USAGE_OUTSIDE_ERROR);
  });
});
