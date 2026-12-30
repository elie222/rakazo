export const MAX_CONSECUTIVE_CI_REPAIRS = 3;
export const DEFAULT_RUN_FIRST_SKIP_EXIT_CODE = 78;

const FAILURE_CONCLUSIONS = new Set(["failure", "timed_out"]);

export interface EvaluateCiRepairTriggerInput {
  /** Only trigger for pull requests originating from the same repository (never forks). */
  sameRepoPr: boolean;
  /** CI run conclusion (e.g. "failure", "timed_out", "success", "cancelled"). */
  conclusion: string;
  /** Head commit SHA of the failing CI run. */
  commitSha: string;
  /** Commit SHAs that already triggered a repair run on this pull request. */
  repairedCommitShas: readonly string[];
  /** Commit SHAs with active in-flight repair runs on this pull request. */
  activeRepairCommitShas: readonly string[];
  /** Number of consecutive repair runs already started on this pull request. */
  consecutiveRepairCount: number;
  maxConsecutiveRepairs?: number;
}

export type CiRepairTriggerDecision =
  | {
      start: true;
      commitSha: string;
      cancelCommitShas: string[];
    }
  | {
      start: false;
      reason: "fork_pr" | "not_failure" | "already_repaired_commit" | "max_consecutive_reached";
    };

/**
 * Evaluate whether a CI completion event should start a PR repair run following #7994:
 * - Same-repository pull requests only.
 * - Failure conclusions only (`failure`, `timed_out`).
 * - At most one repair run per commit SHA.
 * - At most 3 consecutive repair runs per PR (configurable).
 * - Older in-flight repair runs on the same PR are marked for cancellation.
 */
export function evaluateCiRepairTrigger(
  input: EvaluateCiRepairTriggerInput,
): CiRepairTriggerDecision {
  if (!input.sameRepoPr) return { start: false, reason: "fork_pr" };
  const conclusion = input.conclusion.trim().toLowerCase();
  if (!FAILURE_CONCLUSIONS.has(conclusion)) return { start: false, reason: "not_failure" };

  const sha = input.commitSha.trim().toLowerCase();
  if (input.repairedCommitShas.some((existing) => existing.trim().toLowerCase() === sha)) {
    return { start: false, reason: "already_repaired_commit" };
  }

  const maxRepairs = input.maxConsecutiveRepairs ?? MAX_CONSECUTIVE_CI_REPAIRS;
  if (input.consecutiveRepairCount >= maxRepairs) {
    return { start: false, reason: "max_consecutive_reached" };
  }

  const cancelCommitShas = input.activeRepairCommitShas.filter(
    (active) => active.trim().toLowerCase() !== sha,
  );
  return {
    start: true,
    commitSha: sha,
    cancelCommitShas,
  };
}

/**
 * Interpret a routine's optional run-first command exit code.
 * The reserved skip exit code ends the run without starting a model turn.
 */
export function classifyRunFirstExitCode(
  exitCode: number | null,
  skipExitCode = DEFAULT_RUN_FIRST_SKIP_EXIT_CODE,
): "skip" | "proceed" {
  return exitCode === skipExitCode ? "skip" : "proceed";
}
