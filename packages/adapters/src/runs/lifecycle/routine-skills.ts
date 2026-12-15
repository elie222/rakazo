import { extractForcedSkillName, routineSkillSnapshot } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { ROUTINE_WATCH_NOTE_START } from "../../routines/routine-watch.prompt.js";
import { listAgentSkillRecords } from "../../tools/skill-tools.js";

export function mayContainSkillBody(prompt: string, pluginFree: boolean) {
  return !pluginFree && prompt.startsWith("Use skill: ") && prompt.includes("\n\n");
}

export async function routineHandoverInstructions(
  prisma: PrismaClient,
  task: {
    spaceId: string;
    userId: string;
    prompt: string;
    routinePromptPluginFree: boolean;
    routinePromptSnapshot: boolean;
  },
) {
  const { prompt, spaceId, userId } = task;
  // Quoted watch results and pre-expanded tasks need their own turn's validation.
  if (
    prompt.includes(ROUTINE_WATCH_NOTE_START) ||
    mayContainSkillBody(prompt, task.routinePromptPluginFree)
  )
    return null;
  if (task.routinePromptSnapshot) return task.routinePromptPluginFree ? prompt : null;
  if (!prompt.includes("@") && !extractForcedSkillName(prompt)) return prompt;
  const skills = await listAgentSkillRecords(prisma, { spaceId, userId });
  // Unread steering can become a later turn. Keep revocable plugin content out of it.
  const snapshot = routineSkillSnapshot(prompt, skills);
  return snapshot.routinePromptPluginFree ? snapshot.prompt : null;
}
