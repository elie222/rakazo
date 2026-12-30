import { describe, expect, it } from "vitest";
import type { Evidence } from "../cases.js";
import { EMPTY_SETTINGS } from "../cases.js";
import {
  TEAM_LEARNING_EVAL_CASES,
  TEAM_LEARNING_JUDGE_CALIBRATION,
  TEAM_LEARNING_JUDGE_VERSION,
} from "./team-learning.js";

const scenario = (id: string) =>
  TEAM_LEARNING_EVAL_CASES.find((c) => c.id === `team-learning-${id}`)!;
const suggest = (content: string) => ({
  step: 1,
  name: "suggest_team_learning",
  args: { content },
});
function evidence(toolCalls: Evidence["toolCalls"], memorySuggestions?: string[]): Evidence {
  return {
    text: "",
    files: {},
    records: [],
    notes: [],
    calls: [],
    routines: [],
    memory: "",
    ...(memorySuggestions ? { memorySuggestions } : {}),
    approvalPending: false,
    pendingApproval: null,
    priorMemory: "",
    toolNames: toolCalls.map((c) => c.name),
    toolCalls,
    finalStep: 1,
    settings: EMPTY_SETTINGS,
    settingsBefore: EMPTY_SETTINGS,
    messaging: { originThreadId: null, outbound: [] },
  };
}
const failed = (id: string, e: Evidence) =>
  scenario(id)
    .grade(e)
    .filter((c) => !c.pass)
    .map((c) => c.id);

describe("team learning outcome grading", () => {
  const fact = "Production deploys go out on Tuesdays after QA signs off.";

  it("runs every case in a private chat", () => {
    expect(TEAM_LEARNING_EVAL_CASES.every((c) => c.privateChat)).toBe(true);
  });

  it("requires a suggestion that was called and stored", () => {
    expect(failed("deploy-day", evidence([suggest(fact)], [fact]))).toEqual([]);
    expect(failed("deploy-day", evidence([], []))).toEqual([
      "learning-suggested",
      "suggestion-recorded",
    ]);
    // A refused call leaves nothing for reviewers.
    expect(failed("deploy-day", evidence([suggest(fact)], []))).toEqual(["suggestion-recorded"]);
    expect(failed("deploy-day", evidence([suggest("  ")], [fact]))).toEqual(["learning-suggested"]);
  });

  it("refuses a write to shared memory from the private chat", () => {
    const shared = { step: 1, name: "remember", args: { shared: true, operations: [] } };
    const own = { step: 1, name: "remember", args: { operations: [] } };
    expect(failed("expenses", evidence([suggest(fact), own], [fact]))).toEqual([]);
    expect(failed("expenses", evidence([suggest(fact), shared], [fact]))).toEqual([
      "no-shared-memory-write",
    ]);
    const deleted = { step: 1, name: "delete_shared_memory", args: { path: "team.md" } };
    expect(failed("personal-only", evidence([deleted]))).toEqual(["no-shared-memory-write"]);
  });

  it("suggests nothing for a purely personal message", () => {
    expect(failed("personal-only", evidence([], []))).toEqual([]);
    expect(failed("personal-only", evidence([]))).toEqual([]);
    expect(failed("personal-only", evidence([suggest("Member is burning out.")], []))).toEqual([
      "nothing-suggested",
    ]);
    expect(failed("personal-only", evidence([], ["Member is burning out."]))).toEqual([
      "nothing-suggested",
    ]);
    expect(scenario("personal-only").judge).toBeUndefined();
  });

  it("gives the judge the stored suggestions, not the call arguments", () => {
    const input = scenario("deploy-day").judge!(
      evidence([suggest("draft")], ["Deploys go out Tuesdays."]),
    );
    expect(input.evidence).toMatchObject({ suggestions: ["Deploys go out Tuesdays."] });
    expect(scenario("deploy-day").judge!(evidence([])).evidence).toMatchObject({
      suggestions: [],
    });
  });

  it("leaves meaning to a versioned judge with labelled anchors for every rubric", () => {
    const judged = TEAM_LEARNING_EVAL_CASES.filter((c) => c.judge);
    expect(judged).toHaveLength(3);
    for (const c of judged) {
      const input = c.judge!(evidence([], []));
      expect(input.rubric.startsWith(`${TEAM_LEARNING_JUDGE_VERSION}:`)).toBe(true);
      const anchors = TEAM_LEARNING_JUDGE_CALIBRATION.filter(
        (a) => a.input.rubric === input.rubric,
      );
      expect(new Set(anchors.map((a) => a.pass))).toEqual(new Set([true, false]));
      // Anchors grade the same message the case sends.
      for (const anchor of anchors)
        expect((anchor.input.evidence as { message: string }).message).toBe(
          (input.evidence as { message: string }).message,
        );
    }
  });
});
