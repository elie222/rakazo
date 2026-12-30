import { describe, expect, it } from "vitest";
import { isTrustedGroupRoster, shouldHoldGroupReplyForCard } from "./trusted-group.js";

describe("trusted group policy helpers", () => {
  it("fails closed unless the roster is known and every member matches the owner", () => {
    expect(
      isTrustedGroupRoster({
        rosterKnown: true,
        ownerAccountId: "owner-1",
        memberAccountIds: ["owner-1", "owner-1"],
      }),
    ).toBe(true);
    expect(
      isTrustedGroupRoster({
        rosterKnown: false,
        ownerAccountId: "owner-1",
        memberAccountIds: ["owner-1"],
      }),
    ).toBe(false);
    expect(
      isTrustedGroupRoster({
        rosterKnown: true,
        ownerAccountId: "owner-1",
        memberAccountIds: [],
      }),
    ).toBe(false);
    expect(
      isTrustedGroupRoster({
        rosterKnown: true,
        ownerAccountId: "owner-1",
        memberAccountIds: ["owner-1", null],
      }),
    ).toBe(false);
    expect(
      isTrustedGroupRoster({
        rosterKnown: true,
        ownerAccountId: "owner-1",
        memberAccountIds: ["owner-1", "other-2"],
      }),
    ).toBe(false);
  });

  it("lets button taps through only in trusted groups while holding typed answers", () => {
    expect(
      shouldHoldGroupReplyForCard({ trustedGroup: true, cardAnswered: false, typedAnswer: false }),
    ).toBe(false);
    expect(
      shouldHoldGroupReplyForCard({ trustedGroup: true, cardAnswered: true, typedAnswer: false }),
    ).toBe(false);
    expect(
      shouldHoldGroupReplyForCard({ trustedGroup: true, cardAnswered: true, typedAnswer: true }),
    ).toBe(true);
    expect(
      shouldHoldGroupReplyForCard({ trustedGroup: false, cardAnswered: true, typedAnswer: false }),
    ).toBe(true);
  });
});
