export const TOOL_RESULT_UNAVAILABLE = "That tool result is unavailable in this attempt.";
export const TOOL_RESULT_BAD_OFFSET =
  "Invalid offset. Use nextOffset from the previous page or omit offset to start again.";
export const RECOVERABLE_TEXT_OMITTED = "[…]";

const RECOVERY_NOTICE_LEAD = '[Autobots shortened this result. Read it with read_tool_result, id "';
const RECOVERY_NOTICE_END = '".]';
const RECOVERY_EXPIRED =
  "[Autobots shortened this result. The omitted text was kept for the earlier attempt and is now unavailable.]";

export function toolResultRecoveryNotice(id: string): string {
  return RECOVERY_NOTICE_LEAD + id + RECOVERY_NOTICE_END;
}

export function expireToolResultNotice(text: string): string {
  if (!text.startsWith(RECOVERY_NOTICE_LEAD)) return text;
  const end = text.indexOf(RECOVERY_NOTICE_END, RECOVERY_NOTICE_LEAD.length);
  return end < 0 ? text : RECOVERY_EXPIRED + text.slice(end + RECOVERY_NOTICE_END.length);
}
