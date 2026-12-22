import { isSkillWriteTool } from "../../skills/skill-nudge.js";

const MEMORY_WRITE_TOOLS = new Set(["remember", "save_memory", "suggest_team_learning"]);

/** A memory or skill save, whose text later runs read as their own context. */
export function isSavedContextWriteTool(toolName: string): boolean {
  return MEMORY_WRITE_TOOLS.has(toolName) || isSkillWriteTool(toolName);
}

/**
 * A memory or skill save is checked by the approval model in Auto once outside text entered the
 * run (see isRunTainted): saved text outlives the run, so text written there would steer every
 * later run. Like every taint check it only informs the review; Ask and Never ask treat the save
 * as they treat any other. The predicate is only checked for these writes.
 */
export async function savedContextWriteNeedsReview(
  toolName: string,
  actionTainted: () => Promise<boolean>,
): Promise<boolean> {
  return isSavedContextWriteTool(toolName) && (await actionTainted());
}
