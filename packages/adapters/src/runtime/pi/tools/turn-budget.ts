import { automated } from "../../../messaging/automated-messages.prompt.js";
import { WRAP_UP_PROMPT } from "../../../runs/assembly/continuation.prompt.js";
import type { ToolCallBudget } from "./pi-runtime-tools.js";
import { toolCallBudgetWarningFor } from "./pi-runtime-tools.js";

/** Warn once, then give the model one chance to answer after the wrap-up request. */
export function turnBudget(budget: ToolCallBudget, wrapUpAfter: number | undefined) {
  let phase: "open" | "warned" | "wrapping" | "ignored" = "open";
  return {
    afterTools(): { action: "end" } | { action: "steer"; content: string } | undefined {
      if (phase === "wrapping" || phase === "ignored") {
        phase = "ignored";
        return { action: "end" };
      }
      if (wrapUpAfter && budget.count >= wrapUpAfter) {
        phase = "wrapping";
        return { action: "steer", content: WRAP_UP_PROMPT };
      }
      const warning = phase === "open" && toolCallBudgetWarningFor(budget);
      if (!warning) return;
      phase = "warned";
      return { action: "steer", content: automated(warning) };
    },
    get ignoredWrapUp() {
      return phase === "ignored";
    },
  };
}
