/**
 * A reminder inside a long run to save what it learned. The system prompt already asks for
 * skills; this puts the same question in front of the model once the task has produced enough
 * tool work, so a reusable procedure does not die with the conversation.
 */

/** Tool calls between reminders. */
export const SKILL_NUDGE_INTERVAL_TOOL_CALLS = 10;

/** The most reminders one run gets, so a long task is not interrupted forever. */
export const MAX_SKILL_NUDGES_PER_RUN = 2;

/** Writing a skill is the behavior the reminder asks for, so it restarts the count. */
export function isSkillWriteTool(toolName: string): boolean {
  return toolName === "skill_create" || toolName === "skill_update";
}

/** A skill write is also a deferred built-in, so it usually arrives through `use_tool`. */
export function isSkillWriteCall(toolName: string, args: unknown): boolean {
  if (isSkillWriteTool(toolName)) return true;
  if (toolName !== "use_tool") return false;
  const name = (args as { name?: unknown } | null | undefined)?.name;
  return typeof name === "string" && isSkillWriteTool(name);
}

export function skillNudgeDue(input: {
  toolCallsSinceSkill: number;
  nudgesSent: number;
  skillToolsAvailable: boolean;
}): boolean {
  return (
    input.skillToolsAvailable &&
    input.nudgesSent < MAX_SKILL_NUDGES_PER_RUN &&
    input.toolCallsSinceSkill >= SKILL_NUDGE_INTERVAL_TOOL_CALLS
  );
}
