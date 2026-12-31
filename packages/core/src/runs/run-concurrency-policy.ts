export type RunConcurrencyDecision =
  | { mode: "run_now"; acquireComputerLease: boolean }
  | { mode: "queue_for_computer" }
  | { mode: "steer_active_run" }
  | { mode: "reject_hop_limit" };

export type RunConcurrencyInput = {
  /** Whether the bot already has an active run in flight. */
  hasActiveRun: boolean;
  /** Whether the active run currently holds the bot's computer lease. */
  activeRunHoldsComputer: boolean;
  /** Whether the incoming work requires the bot's computer lease. */
  needsComputerLease: boolean;
  /** Whether the incoming work is a quick chat/status reply or lightweight routine tick. */
  kind: "chat_reply" | "routine_tick" | "computer_task";
  /** Current handoff hop count and configured cap. */
  hopCount?: number;
  maxHops?: number;
  /** Explicit opt-in flag for answering non-computer turns alongside an active run. */
  allowConcurrentWithoutComputer?: boolean;
};

/**
 * Decide whether incoming work can run immediately, must wait for the computer lease,
 * or should steer the active run — enforcing one computer lease and the hop limit.
 */
export function decideRunConcurrency(input: RunConcurrencyInput): RunConcurrencyDecision {
  if (
    input.hopCount !== undefined &&
    input.maxHops !== undefined &&
    input.hopCount >= input.maxHops
  ) {
    return { mode: "reject_hop_limit" };
  }
  if (!input.hasActiveRun) {
    return { mode: "run_now", acquireComputerLease: input.needsComputerLease };
  }
  if (input.needsComputerLease) {
    return input.activeRunHoldsComputer
      ? { mode: "queue_for_computer" }
      : { mode: "run_now", acquireComputerLease: true };
  }
  if (input.allowConcurrentWithoutComputer && input.kind !== "computer_task") {
    return { mode: "run_now", acquireComputerLease: false };
  }
  return { mode: "steer_active_run" };
}
