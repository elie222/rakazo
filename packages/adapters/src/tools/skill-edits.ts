import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  AVAILABILITY_SELECT,
  readJsonColumn,
  retryWhileDatabaseUnavailable,
  runAsSystem,
  spaceAvailability,
} from "@rakazo/db";
import * as z from "zod";

const MAX_SKILL_EDITS = 20;

/** One change to one text of a skill, as kept in `agent_skills.edits`, newest first. */
const StoredSkillEdit = z.object({
  id: z.string(),
  /** The file's path; null for SKILL.md. */
  path: z.string().nullable(),
  /** Null before a file was added, and after it was removed. */
  before: z.string().nullable(),
  after: z.string().nullable(),
  /** The bot that made the edit and its name then, which still names it once it is gone. */
  botId: z.string().optional(),
  botName: z.string().optional(),
  /** Set when a person made the edit. */
  userId: z.string().optional(),
  undone: z.boolean(),
  createdAt: z.string(),
});
type StoredSkillEdit = z.infer<typeof StoredSkillEdit>;

export function readSkillEdits(skillId: string, value: unknown): StoredSkillEdit[] {
  const row = { table: "agent_skills", column: "edits", id: skillId };
  return readJsonColumn(StoredSkillEdit.array(), value, row, "reject");
}

/** Every writer of a skill's text or files holds this row lock, so no edit drops another's entry. */
export async function lockSkillEdits(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  skillId: string,
): Promise<StoredSkillEdit[]> {
  const [row] = await tx.$queryRaw<{ edits: unknown }[]>`
    SELECT edits FROM agent_skills WHERE id = ${skillId} FOR UPDATE`;
  return row ? readSkillEdits(skillId, row.edits) : [];
}

const SkillEditAuthor = StoredSkillEdit.pick({ botId: true, botName: true, userId: true });
export type SkillEditAuthor = z.infer<typeof SkillEditAuthor>;

/** Who made the latest edit that is not rolled back, read without the texts stored beside it. */
export async function lastSkillEditAuthor(
  db: Pick<PrismaClient, "$queryRaw">,
  skillId: string,
): Promise<SkillEditAuthor | undefined> {
  const [row] = await db.$queryRaw<{ author: unknown }[]>`
    SELECT entry.edit - ARRAY['before', 'after'] AS author
    FROM agent_skills, jsonb_array_elements(edits) WITH ORDINALITY AS entry(edit, position)
    WHERE agent_skills.id = ${skillId} AND NOT (entry.edit->>'undone')::boolean
    ORDER BY entry.position LIMIT 1`;
  return row && SkillEditAuthor.parse(row.author);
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

export function addSkillEdit(
  edits: StoredSkillEdit[],
  edit: Omit<StoredSkillEdit, "id" | "undone" | "createdAt">,
): StoredSkillEdit[] {
  if (edit.before === edit.after) return edits;
  const added = { ...edit, id: randomUUID(), undone: false, createdAt: new Date().toISOString() };
  return [added, ...edits].slice(0, MAX_SKILL_EDITS);
}
