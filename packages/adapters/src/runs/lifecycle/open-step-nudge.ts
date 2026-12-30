import { createHash } from "node:crypto";

export type TaskStepStatus =
  | "pending"
  | "in_progress"
  | "done"
  | "skipped"
  | "blocked_user"
  | "blocked_approval"
  | "blocked_payment"
  | "blocked_bot";

export interface WatchedTaskStep {
  id: string;
  status: TaskStepStatus;
}

export interface ShouldNudgeOpenStepsInput {
  enabled: boolean;
  hasRunningOrQueued: boolean;
  waitingOnExternal: boolean;
  steps: readonly WatchedTaskStep[];
  lastNudgedStateKey?: string | null;
}

export type OpenStepNudgeDecision =
  | {
      nudge: true;
      stateKey: string;
      openStepCount: number;
    }
  | {
      nudge: false;
      reason:
        | "disabled"
        | "busy"
        | "waiting_external"
        | "blocked"
        | "no_open_steps"
        | "already_nudged";
    };

const BLOCKED_STATUSES = new Set<TaskStepStatus>([
  "blocked_user",
  "blocked_approval",
  "blocked_payment",
  "blocked_bot",
]);

/**
 * Deterministic fingerprint of a task list's step IDs and statuses so a bot
 * that stops again on the same state is not nudged in a loop.
 */
export function computeTaskListStateKey(steps: readonly WatchedTaskStep[]): string {
  const canonical = steps.map((step) => `${step.id}:${step.status}`).join("\n");
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Decide whether to nudge a bot whose turn ended with unblocked open steps.
 * Off unless explicitly enabled; never nudges when busy, waiting on someone,
 * blocked on user/approval/payment/bot, or already nudged for this exact state.
 */
export function shouldNudgeOpenSteps(input: ShouldNudgeOpenStepsInput): OpenStepNudgeDecision {
  if (!input.enabled) return { nudge: false, reason: "disabled" };
  if (input.hasRunningOrQueued) return { nudge: false, reason: "busy" };
  if (input.waitingOnExternal) return { nudge: false, reason: "waiting_external" };

  let openStepCount = 0;
  for (const step of input.steps) {
    if (BLOCKED_STATUSES.has(step.status)) {
      return { nudge: false, reason: "blocked" };
    }
    if (step.status === "pending" || step.status === "in_progress") {
      openStepCount += 1;
    }
  }
  if (openStepCount === 0) return { nudge: false, reason: "no_open_steps" };

  const stateKey = computeTaskListStateKey(input.steps);
  if (input.lastNudgedStateKey === stateKey) {
    return { nudge: false, reason: "already_nudged" };
  }

  return { nudge: true, stateKey, openStepCount };
}
