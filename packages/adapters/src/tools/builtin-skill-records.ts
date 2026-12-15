import type { SkillRecord } from "@rakazo/core";
import { skillCategory } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { BUILTIN_AGENT_SKILLS } from "./builtin-skills.prompt.js";

export function builtinAgentSkillRecords(
  hidden?: ReadonlySet<string>,
): Array<SkillRecord & { id: string }> {
  return BUILTIN_AGENT_SKILLS.filter((skill) => !hidden?.has(skill.name.toLowerCase())).map(
    (skill) => ({
      id: `builtin:${skill.name}`,
      name: skill.name,
      description: skill.description,
      category: skillCategory(skill.content),
      content: skill.content,
      source: "builtin" as const,
      readOnly: true,
    }),
  );
}

export async function hiddenBuiltinSkillNames(
  prisma: Partial<Pick<PrismaClient, "user">>,
  userId: string,
): Promise<Set<string>> {
  const row = await prisma.user?.findUnique({
    where: { id: userId },
    select: { hiddenBuiltinSkills: true },
  });
  return new Set((row?.hiddenBuiltinSkills ?? []).map((name) => name.toLowerCase()));
}
