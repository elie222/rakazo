import { describe, expect, it } from "vitest";
import {
  classifyRunFirstExitCode,
  DEFAULT_RUN_FIRST_SKIP_EXIT_CODE,
  evaluateCiRepairTrigger,
  MAX_CONSECUTIVE_CI_REPAIRS,
} from "./ci-repair-trigger.js";

describe("evaluateCiRepairTrigger", () => {
  const base = {
    sameRepoPr: true,
    conclusion: "failure",
    commitSha: "abc123",
    repairedCommitShas: [] as string[],
    activeRepairCommitShas: ["old999"],
    consecutiveRepairCount: 1,
  };

  it("starts a repair run for a same-repo failing PR and cancels older active commits", () => {
    expect(evaluateCiRepairTrigger(base)).toEqual({
      start: true,
      commitSha: "abc123",
      cancelCommitShas: ["old999"],
    });
    expect(evaluateCiRepairTrigger({ ...base, conclusion: "timed_out" }).start).toBe(true);
  });

  it("rejects forks, non-failure conclusions, duplicate commits, and consecutive limit", () => {
    expect(evaluateCiRepairTrigger({ ...base, sameRepoPr: false })).toEqual({
      start: false,
      reason: "fork_pr",
    });
    expect(evaluateCiRepairTrigger({ ...base, conclusion: "success" })).toEqual({
      start: false,
      reason: "not_failure",
    });
    expect(evaluateCiRepairTrigger({ ...base, repairedCommitShas: ["ABC123"] })).toEqual({
      start: false,
      reason: "already_repaired_commit",
    });
    expect(
      evaluateCiRepairTrigger({ ...base, consecutiveRepairCount: MAX_CONSECUTIVE_CI_REPAIRS }),
    ).toEqual({
      start: false,
      reason: "max_consecutive_reached",
    });
  });
});

describe("classifyRunFirstExitCode", () => {
  it("skips the model turn only when the reserved exit code is returned", () => {
    expect(classifyRunFirstExitCode(DEFAULT_RUN_FIRST_SKIP_EXIT_CODE)).toBe("skip");
    expect(classifyRunFirstExitCode(0)).toBe("proceed");
    expect(classifyRunFirstExitCode(1)).toBe("proceed");
    expect(classifyRunFirstExitCode(null)).toBe("proceed");
    expect(classifyRunFirstExitCode(42, 42)).toBe("skip");
  });
});
