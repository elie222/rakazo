import { describe, expect, it } from "vitest";
import type { WatchedTaskStep } from "./open-step-nudge.js";
import { computeTaskListStateKey, shouldNudgeOpenSteps } from "./open-step-nudge.js";

const openList: WatchedTaskStep[] = [
  { id: "1", status: "done" },
  { id: "2", status: "done" },
  { id: "3", status: "pending" },
  { id: "4", status: "pending" },
];

describe("shouldNudgeOpenSteps", () => {
  it("nudges once when enabled, idle, unblocked, and open steps remain", () => {
    const decision = shouldNudgeOpenSteps({
      enabled: true,
      hasRunningOrQueued: false,
      waitingOnExternal: false,
      steps: openList,
    });
    expect(decision).toEqual({
      nudge: true,
      stateKey: computeTaskListStateKey(openList),
      openStepCount: 2,
    });

    if (decision.nudge) {
      expect(
        shouldNudgeOpenSteps({
          enabled: true,
          hasRunningOrQueued: false,
          waitingOnExternal: false,
          steps: openList,
          lastNudgedStateKey: decision.stateKey,
        }),
      ).toEqual({ nudge: false, reason: "already_nudged" });
    }
  });

  it("nudges again once the task list state advances", () => {
    const previousKey = computeTaskListStateKey(openList);
    const advanced: WatchedTaskStep[] = [
      { id: "1", status: "done" },
      { id: "2", status: "done" },
      { id: "3", status: "done" },
      { id: "4", status: "in_progress" },
    ];
    expect(
      shouldNudgeOpenSteps({
        enabled: true,
        hasRunningOrQueued: false,
        waitingOnExternal: false,
        steps: advanced,
        lastNudgedStateKey: previousKey,
      }),
    ).toEqual({
      nudge: true,
      stateKey: computeTaskListStateKey(advanced),
      openStepCount: 1,
    });
  });

  it("refuses to nudge when disabled, busy, waiting, blocked, or complete", () => {
    const base = {
      enabled: true,
      hasRunningOrQueued: false,
      waitingOnExternal: false,
      steps: openList,
    };
    expect(shouldNudgeOpenSteps({ ...base, enabled: false })).toEqual({
      nudge: false,
      reason: "disabled",
    });
    expect(shouldNudgeOpenSteps({ ...base, hasRunningOrQueued: true })).toEqual({
      nudge: false,
      reason: "busy",
    });
    expect(shouldNudgeOpenSteps({ ...base, waitingOnExternal: true })).toEqual({
      nudge: false,
      reason: "waiting_external",
    });
    expect(
      shouldNudgeOpenSteps({
        ...base,
        steps: [
          { id: "1", status: "done" },
          { id: "2", status: "blocked_approval" },
        ],
      }),
    ).toEqual({ nudge: false, reason: "blocked" });
    expect(
      shouldNudgeOpenSteps({
        ...base,
        steps: [
          { id: "1", status: "done" },
          { id: "2", status: "skipped" },
        ],
      }),
    ).toEqual({ nudge: false, reason: "no_open_steps" });
  });
});
