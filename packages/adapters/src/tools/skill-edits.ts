import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  AVAILABILITY_SELECT,
  lockRows,
  retryWhileDatabaseUnavailable,
  runAsSystem,
  spaceAvailability,
} from "@rakazo/db";

export type SkillEditAuthor = {
  botId?: string | null;
  botName?: string | null;
  userId?: string | null;
};

/** One supporting file's text from a skill's `files` JSON column, or null when absent. */
export function skillFileAt(files: unknown, path: string): string | null {
  if (!files || typeof files !== "object" || Array.isArray(files)) return null;
  const record = files as Record<string, unknown>;
  if (!Object.hasOwn(record, path)) return null;
  const value = record[path];
  return typeof value === "string" ? value : null;
}

/** Every writer of a skill's text or files holds this row lock so revision numbers stay ordered. */
export async function lockSkillRow(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  skillId: string,
): Promise<void> {
  await lockRows(tx, { agent_skills: skillId });
}

/** Tells every Space where the skill is available that it changed. */
export async function signalSkillChange(
  prisma: PrismaClient,
  events: Pick<ThreadEvents, "publishSpaceChange"> | undefined,
  skillId: string,
): Promise<void> {
  if (!events?.publishSpaceChange) return;
  const findSpaces = async () => {
    const skill = await prisma.agentSkill.findUnique({
      where: { id: skillId },
      select: {
        organizationId: true,
        userId: true,
        spaceId: true,
        allSpaces: true,
        availableIn: AVAILABILITY_SELECT,
      },
    });
    if (!skill) return [];
    const { allSpaces, spaceIds } = spaceAvailability(skill);
    return prisma.space.findMany({
      where: {
        deletingAt: null,
        ...(skill.organizationId
          ? { organizationId: skill.organizationId }
          : allSpaces && skill.userId
            ? { memberships: { some: { userId: skill.userId } } }
            : { id: { in: spaceIds } }),
      },
      select: { id: true },
    });
  };
  const spaces = await retryWhileDatabaseUnavailable(
    () => runAsSystem("notify Spaces where a changed skill is available", findSpaces),
    { source: "skill change signal", waitMs: 15_000 },
  );
  await Promise.all(spaces.map(({ id }) => events.publishSpaceChange?.(id, "capabilities")));
}
