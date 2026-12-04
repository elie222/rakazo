export const TOOL_RESULT_UNAVAILABLE = "That tool result is unavailable in this attempt.";
export const RECOVERABLE_TEXT_OMITTED = "[…]";

export function toolResultRecoveryNotice(id: string): string {
  return `[Rakazo shortened this result. Read it with read_tool_result, id "${id}".]`;
}
