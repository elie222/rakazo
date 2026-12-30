import { describe, expect, it } from "vitest";
import {
  formatPlanContext,
  MAX_PLAN_STEPS,
  normalizePlanSteps,
  shouldCarryPlan,
} from "./live-plan.js";

describe("normalizePlanSteps", () => {
  it("trims fields, keeps blockedOn only when blocked, and drops non-positive helper counts", () => {
    expect(
      normalizePlanSteps([
        {
          id: " 1 ",
          title: " Run tests ",
          status: "in_progress",
          blockedOn: "Alice",
          helperCount: 2,
        },
        { id: "2", title: "Wait for review", status: "blocked", blockedOn: "  PR review  " },
        { id: "3", title: "Ship", status: "pending", helperCount: 0 },
      ]),
    ).toEqual([
      { id: "1", title: "Run tests", status: "in_progress", helperCount: 2 },
      { id: "2", title: "Wait for review", status: "blocked", blockedOn: "PR review" },
      { id: "3", title: "Ship", status: "pending" },
    ]);
  });

  it("rejects empty IDs, empty titles, duplicate IDs, and oversized plans", () => {
    expect(() => normalizePlanSteps([{ id: " ", title: "Task", status: "pending" }])).toThrow(
      /id must not be empty/,
    );
    expect(() => normalizePlanSteps([{ id: "1", title: "  ", status: "pending" }])).toThrow(
      /title must not be empty/,
    );
    expect(() =>
      normalizePlanSteps([
        { id: "1", title: "A", status: "pending" },
        { id: "1", title: "B", status: "done" },
      ]),
    ).toThrow(/Duplicate plan step id/);
    expect(() =>
      normalizePlanSteps(
        Array.from({ length: MAX_PLAN_STEPS + 1 }, (_, i) => ({
          id: String(i),
          title: `Step ${i}`,
          status: "pending" as const,
        })),
      ),
    ).toThrow(/must not exceed/);
  });
});

describe("shouldCarryPlan and formatPlanContext", () => {
  it("stops carrying once empty or every step is done", () => {
    expect(shouldCarryPlan([])).toBe(false);
    expect(formatPlanContext([])).toBeNull();
    const done = [{ id: "1", title: "Fix bug", status: "done" as const }];
    expect(shouldCarryPlan(done)).toBe(false);
    expect(formatPlanContext(done)).toBeNull();
  });

  it("formats active steps with blocked-on and helper lines", () => {
    const context = formatPlanContext([
      { id: "1", title: "Fix tests", status: "done" },
      { id: "2", title: "Run checks", status: "in_progress", helperCount: 1 },
      { id: "3", title: "Merge PR", status: "blocked", blockedOn: "maintainer review" },
      { id: "4", title: "Verify deploy", status: "pending" },
    ]);
    expect(context).toBe(
      [
        "Current plan:",
        "[x] Fix tests",
        "[~] Run checks",
        "  1 helper working",
        "[!] Merge PR (waiting on maintainer review)",
        "[ ] Verify deploy",
      ].join("\n"),
    );
  });
});
