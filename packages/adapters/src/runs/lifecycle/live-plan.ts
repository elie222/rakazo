export const PLAN_STEP_STATUSES = ["pending", "in_progress", "done", "blocked"] as const;
export type PlanStepStatus = (typeof PLAN_STEP_STATUSES)[number];

export const MAX_PLAN_STEPS = 20;

export interface PlanStep {
  id: string;
  title: string;
  status: PlanStepStatus;
  /** Who or what this step is waiting on (kept only when status === "blocked"). */
  blockedOn?: string;
  /** Active subagents currently working on this step. */
  helperCount?: number;
}

/**
 * Validate and normalize a bot's live plan steps.
 * Throws on invalid IDs, empty titles, duplicate IDs, or exceeding MAX_PLAN_STEPS.
 */
export function normalizePlanSteps(steps: readonly PlanStep[]): PlanStep[] {
  if (steps.length > MAX_PLAN_STEPS) {
    throw new Error(`Plan must not exceed ${MAX_PLAN_STEPS} steps.`);
  }
  const seen = new Set<string>();
  return steps.map((step) => {
    const id = step.id.trim();
    const title = step.title.trim();
    if (!id) throw new Error("Plan step id must not be empty.");
    if (!title) throw new Error("Plan step title must not be empty.");
    if (seen.has(id)) throw new Error(`Duplicate plan step id: ${id}`);
    seen.add(id);

    const blockedOn =
      step.status === "blocked" && step.blockedOn?.trim() ? step.blockedOn.trim() : undefined;
    const helperCount =
      step.helperCount !== undefined &&
      Number.isSafeInteger(step.helperCount) &&
      step.helperCount > 0
        ? step.helperCount
        : undefined;

    return {
      id,
      title,
      status: step.status,
      ...(blockedOn ? { blockedOn } : {}),
      ...(helperCount ? { helperCount } : {}),
    };
  });
}

/**
 * Whether a plan should continue to be carried into subsequent turns.
 * Stops carrying once the list is empty or every step is done.
 */
export function shouldCarryPlan(steps: readonly PlanStep[]): boolean {
  return steps.some((step) => step.status !== "done");
}

/**
 * Format active plan state for per-turn context (never the cached prompt prefix).
 * Returns null when the plan is empty or fully completed.
 */
export function formatPlanContext(steps: readonly PlanStep[]): string | null {
  if (!shouldCarryPlan(steps)) return null;
  const lines = ["Current plan:"];
  for (const step of steps) {
    const marker =
      step.status === "done"
        ? "[x]"
        : step.status === "in_progress"
          ? "[~]"
          : step.status === "blocked"
            ? "[!]"
            : "[ ]";
    const blockedSuffix =
      step.status === "blocked" && step.blockedOn ? ` (waiting on ${step.blockedOn})` : "";
    lines.push(`${marker} ${step.title}${blockedSuffix}`);
    if (step.helperCount && step.helperCount > 0) {
      const noun = step.helperCount === 1 ? "helper" : "helpers";
      lines.push(`  ${step.helperCount} ${noun} working`);
    }
  }
  return lines.join("\n");
}
