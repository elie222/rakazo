import { describe, expect, it } from "vitest";
import { resolveShowAutomaticAppCards, shouldEmitAppCard } from "./app-card-policy.js";

describe("resolveShowAutomaticAppCards", () => {
  it("defaults to off and lets routine overrides win over account defaults", () => {
    expect(resolveShowAutomaticAppCards({})).toBe(false);
    expect(resolveShowAutomaticAppCards({ accountDefault: true })).toBe(true);
    expect(resolveShowAutomaticAppCards({ accountDefault: true, routineOverride: false })).toBe(
      false,
    );
    expect(resolveShowAutomaticAppCards({ accountDefault: false, routineOverride: true })).toBe(
      true,
    );
  });
});

describe("shouldEmitAppCard", () => {
  it("suppresses automatic cards when off, but always keeps approvals, questions, and explicit views", () => {
    expect(shouldEmitAppCard({})).toBe(false);
    expect(shouldEmitAppCard({ accountDefault: true })).toBe(true);
    expect(shouldEmitAppCard({ accountDefault: false, isApproval: true })).toBe(true);
    expect(shouldEmitAppCard({ accountDefault: false, isQuestion: true })).toBe(true);
    expect(shouldEmitAppCard({ accountDefault: false, explicitlyRequested: true })).toBe(true);
  });
});
