import { describe, expect, it } from "vitest";
import type { ActionApprovalResolved } from "./action-approval.js";
import type { ClassifyActionInput, PastDecision } from "./action-classifier.js";
import {
  argsShapeOf,
  classifyAction,
  PRECEDENT_APPROVALS,
  PRECEDENT_WINDOW_DAYS,
  targetKeyFor,
  UNDO_PAUSE_DAYS,
} from "./action-classifier.js";

const NOW = new Date("2026-12-01T12:00:00.000Z");
const OWNER = "user-owner";
const DEFAULT_RULES: ActionApprovalResolved = {
  decision: "ask",
  source: "default",
  matchingRules: [],
  decisiveRules: [],
};
const SAMPLE_ARGS = { pageId: "page-1", markdown: "Updated notes" };

function approvedDecision(daysAgo: number, overrides: Partial<PastDecision> = {}): PastDecision {
  return {
    decision: "approved",
    decidedByUserId: OWNER,
    cleanRun: true,
    argsShape: argsShapeOf(SAMPLE_ARGS),
    createdAt: new Date(NOW.getTime() - daysAgo * 86_400_000),
    ...overrides,
  };
}

function baseInput(overrides: Partial<ClassifyActionInput> = {}): ClassifyActionInput {
  return {
    call: { toolName: "save_page", args: SAMPLE_ARGS },
    rules: DEFAULT_RULES,
    mandatory: false,
    consequential: true,
    untrustedContentSeen: false,
    autoReviewEnabled: true,
    history: [approvedDecision(10), approvedDecision(5), approvedDecision(1)],
    ownerUserId: OWNER,
    now: NOW,
    ...overrides,
  };
}

describe("classifyAction", () => {
  it("approves an undoable internal write once the owner has approved it 3 times cleanly", () => {
    const result = classifyAction(baseInput());
    expect(result.decision).toBe("approve");
    expect(result.basis).toBe("precedent");
    expect(result.precedent?.approvals).toBe(PRECEDENT_APPROVALS);
  });

  it("asks when fewer than 3 approvals exist or approvals are outside the 90-day window", () => {
    const expired = classifyAction(
      baseInput({
        history: [
          approvedDecision(PRECEDENT_WINDOW_DAYS + 1),
          approvedDecision(5),
          approvedDecision(1),
        ],
      }),
    );
    expect(expired.decision).toBe("ask");
    expect(expired.basis).toBe("default");
  });

  it("resets precedent after a denial or undo, and pauses for 7 days after any tool undo", () => {
    const afterDenial = classifyAction(
      baseInput({
        history: [
          approvedDecision(10),
          approvedDecision(5),
          approvedDecision(3, { decision: "denied" }),
          approvedDecision(2),
          approvedDecision(1),
        ],
      }),
    );
    expect(afterDenial.decision).toBe("ask");

    const duringPause = classifyAction(
      baseInput({
        toolUndoneAt: new Date(NOW.getTime() - (UNDO_PAUSE_DAYS - 1) * 86_400_000),
      }),
    );
    expect(duringPause.decision).toBe("ask");

    const afterPause = classifyAction(
      baseInput({
        toolUndoneAt: new Date(NOW.getTime() - (UNDO_PAUSE_DAYS + 1) * 86_400_000),
      }),
    );
    expect(afterPause.decision).toBe("approve");
    expect(afterPause.basis).toBe("precedent");
  });

  it("never auto-approves on precedent when untrusted content was seen or args grow > 4x", () => {
    expect(classifyAction(baseInput({ untrustedContentSeen: true })).decision).toBe("ask");

    const hugeArgs = { pageId: "page-1", markdown: "x".repeat(1000) };
    expect(
      classifyAction(baseInput({ call: { toolName: "save_page", args: hugeArgs } })).decision,
    ).toBe("ask");
  });

  it("ignores approvals made by another space member or automated decisions", () => {
    const otherMember = classifyAction(
      baseInput({
        history: [
          approvedDecision(10, { decidedByUserId: "other-user" }),
          approvedDecision(5),
          approvedDecision(1),
        ],
      }),
    );
    expect(otherMember.decision).toBe("ask");

    const autoOnly = classifyAction(
      baseInput({
        history: [
          approvedDecision(10, { decision: "auto_approved", decidedByUserId: null }),
          approvedDecision(5),
          approvedDecision(1),
        ],
      }),
    );
    expect(autoOnly.decision).toBe("ask");
  });

  it("enforces hard lines (and denies when nobody can be asked) and block rules first", () => {
    const blocked = classifyAction(
      baseInput({
        rules: { decision: "deny", source: "deny", matchingRules: [], decisiveRules: [] },
      }),
    );
    expect(blocked.decision).toBe("deny");
    expect(blocked.basis).toBe("rule");

    const hardLineAsk = classifyAction(
      baseInput({ call: { toolName: "request_purchase", args: { amount: 100 } } }),
    );
    expect(hardLineAsk.decision).toBe("ask");
    expect(hardLineAsk.basis).toBe("hard_line");

    const hardLineDeny = classifyAction(
      baseInput({
        call: { toolName: "request_purchase", args: { amount: 100 } },
        nobodyToAsk: true,
      }),
    );
    expect(hardLineDeny.decision).toBe("deny");
    expect(hardLineDeny.basis).toBe("hard_line");
  });

  it("produces deterministic target keys independent of object key order", () => {
    const a = targetKeyFor("save_page", { pageId: "p1", slug: "s1", markdown: "v1" });
    const b = targetKeyFor("save_page", { slug: "s1", pageId: "p1", markdown: "v2" });
    expect(a).toBe(b);
  });
});
