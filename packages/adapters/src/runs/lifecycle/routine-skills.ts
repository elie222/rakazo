import { expandSkillReferencesInPrompt, extractForcedSkillName } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { ROUTINE_WATCH_NOTE_START } from "../../routines/routine-watch.prompt.js";
import { listAgentSkillRecords } from "../../tools/skill-tools.js";

export function mayContainSkillBody(prompt: string, raw: boolean) {
  return !raw && prompt.startsWith("Use skill: ") && prompt.includes("\n\n");
}

export async function routineHandoverInstructions(
  prisma: PrismaClient,
  task: { spaceId: string; userId: string; prompt: string; routinePromptRaw: boolean },
) {
  const { prompt, spaceId, userId } = task;
  // Quoted watch results and pre-expanded tasks need their own turn's validation.
  if (
    prompt.includes(ROUTINE_WATCH_NOTE_START) ||
    mayContainSkillBody(prompt, task.routinePromptRaw)
  )
    return null;
  if (!prompt.includes("@") && !extractForcedSkillName(prompt)) return prompt;
  const skills = await listAgentSkillRecords(prisma, { spaceId, userId });
  const expanded = expandSkillReferencesInPrompt(prompt, skills);
  // Unread steering can become a later turn. Keep revocable plugin content out of it.
  const withoutPlugins = skills.filter((skill) => skill.source !== "plugin");
  if (
    withoutPlugins.length !== skills.length &&
    expandSkillReferencesInPrompt(prompt, withoutPlugins) !== expanded
  )
    return null;
  return expanded;
}
