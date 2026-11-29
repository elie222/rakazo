import type { MessageBlock } from "@rakazo/contracts";
import { formatCompactDuration } from "@rakazo/core/thread-cards";
import type { Result } from "../../app.contract.d.ts";

type Row = Result<"thread">["rows"][number];
type StepsBlock = Extract<MessageBlock, { kind: "steps" }>;

/** While a run is live only its most recent steps are listed, so a long run stays compact. */
const LIVE_STEP_WINDOW = 6;

/** The tools a bot used as one collapsed line: how many, how long, and each step behind it. */
export function stepsRow(
  block: StepsBlock,
  live: boolean,
): Pick<Row, "text" | "detail" | "note" | "state" | "steps"> {
  const tools = block.steps.reduce((total, step) => total + step.count, 0);
  const shown = live ? block.steps.slice(-LIVE_STEP_WINDOW) : block.steps;
  const current = live ? block.steps.at(-1) : undefined;
  return {
    text: live ? "Working…" : "Done",
    detail: tools === 1 ? "1 tool" : `${tools} tools`,
    note: live ? (current?.label ?? "") : (formatCompactDuration(block.durationMs) ?? ""),
    state: live ? "live" : "done",
    steps: shown.map((step) => ({
      label: step.count > 1 ? `${step.label} ×${step.count}` : step.label,
      state:
        step === current
          ? "current"
          : step.outcomes?.failed && !step.outcomes.succeeded
            ? "failed"
            : "done",
    })),
  };
}
