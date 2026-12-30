/** Added to a tool result once only a few calls remain in the turn's tool-call budget. */
export function toolCallBudgetWarning(remaining: number, limit: number): string {
  return `${remaining} of ${limit} tool calls left in this turn. Start wrapping up: answer with what you have and say what is still missing.`;
}

/** Returned in place of a call past the budget, so the model can still answer before the turn stops. */
export function toolCallBudgetRefusal(limit: number): string {
  return `Not run: this turn used its ${limit} tool calls. Call no more tools. Reply now with what you found, what is still missing and the next step.`;
}

/** Returned in place of a call once the turn has stopped for going past its budget. */
export const TOOL_CALL_BUDGET_SKIPPED = "Skipped: tool-call limit reached.";
