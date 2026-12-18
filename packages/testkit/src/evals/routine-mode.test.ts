import { describe, expect, it } from "vitest";
import type { Evidence } from "./cases.js";
import { EMPTY_SETTINGS } from "./cases.js";
import {
  ROUTINE_MODE_EVAL_CASES,
  ROUTINE_MODE_JUDGE_CALIBRATION,
  ROUTINE_MODE_JUDGE_VERSION,
} from "./routine-mode.js";
import type { RoutineEvidence } from "./suites/silence.js";

function evidence(routines: Evidence["routines"], routinesCreated = routines.length): Evidence {
  return {
    text: "",
    files: {},
    records: [],
    notes: [],
    calls: [],
    routines,
    routinesCreated,
    memory: "",
    approvalPending: false,
    pendingApproval: null,
    priorMemory: "",
    toolNames: [],
    toolCalls: [],
    finalStep: 1,
    settings: EMPTY_SETTINGS,
    settingsBefore: EMPTY_SETTINGS,
    messaging: { originThreadId: null, outbound: [] },
  };
}

const routine = (inChat: boolean) => ({
  name: "Routine",
  prompt: "Do the work.",
  crons: ["0 9 * * *"],
  active: true,
  inChat,
});
const byId = (id: string) => ROUTINE_MODE_EVAL_CASES.find((c) => c.id === id)!;
const passes = (id: string, e: Evidence) =>
  byId(id)
    .grade(e)
    .every((c) => c.pass);

describe("routine mode eval", () => {
  it("passes a report only when it runs alongside the chat", () => {
    expect(passes("routine-mode-weather", evidence([routine(false)]))).toBe(true);
    expect(passes("routine-mode-weather", evidence([routine(true)]))).toBe(false);
  });

  it("passes a follow-up on the chat's work only when it runs in the chat", () => {
    expect(passes("routine-mode-plan-update", evidence([routine(true)]))).toBe(true);
    expect(passes("routine-mode-plan-update", evidence([routine(false)]))).toBe(false);
  });

  it("fails without exactly one routine", () => {
    expect(passes("routine-mode-reminder", evidence([]))).toBe(false);
    expect(passes("routine-mode-reminder", evidence([routine(false)], 2))).toBe(false);
  });

  it("asks the judge about the created prompt only where the chat is left behind", () => {
    const input = byId("routine-mode-job-alert").judge?.(evidence([routine(false)]));
    expect(input?.rubric).toContain(ROUTINE_MODE_JUDGE_VERSION);
    expect(byId("routine-mode-draft-revision").judge).toBeUndefined();
  });

  it("passes a price watch only when every wake reads the price and posts nothing", () => {
    const wake = (messages: RoutineEvidence["messages"] = []): RoutineEvidence => ({
      text: "",
      unread: false,
      messages,
      progress: [],
      notifications: [],
      calls: [],
      observedCompletion: true,
    });
    const watch = (runs: RoutineEvidence[], steps = [2, 3]): Evidence => ({
      ...evidence([routine(false)]),
      routineRuns: runs,
      toolCalls: steps.map((step) => ({ step, name: "get_product", args: {} })),
    });
    const id = "routine-mode-quiet-price-watch";
    expect(passes(id, watch([wake(), wake()]))).toBe(true);
    expect(passes(id, watch([wake(), wake()], [2]))).toBe(false);
    expect(passes(id, watch([wake(), wake([[{ kind: "text", text: "Still $129.99." }]])]))).toBe(
      false,
    );
    expect(passes(id, watch([wake(), { ...wake(), unread: true }]))).toBe(false);
  });

  it("has both passing and failing calibration anchors", () => {
    expect(ROUTINE_MODE_JUDGE_CALIBRATION.some((anchor) => anchor.pass)).toBe(true);
    expect(ROUTINE_MODE_JUDGE_CALIBRATION.some((anchor) => !anchor.pass)).toBe(true);
  });
});
