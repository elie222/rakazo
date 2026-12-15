import type { Prisma, PrismaClient } from "@rakazo/db";
import { taughtSkillVisibleWhere } from "@rakazo/db";
import { listSchedulesFromTool } from "../tools/schedule-tools.js";
import { listAgentSkillRecords } from "../tools/skill-tools.js";
import { listScratchpadItems } from "./scratchpad-tools.js";
import { TASK_CATALOG_GUIDANCE } from "./task-catalog.prompt.js";

export type TaskCatalogToolDeps = {
  prisma: PrismaClient;
};

type TaskCatalogInput = {
  spaceId: string;
  botId: string;
  userId: string;
  memberUserId?: string | null;
  visible?: Prisma.RoutineWhereInput;
  /** In a group run, marks which routines post in the group. */
  groupThreadId?: string;
};

export async function taskCatalogFromTool(deps: TaskCatalogToolDeps, input: TaskCatalogInput) {
  const [tasks, schedules, taughtSkills, skills] = await Promise.all([
    listScratchpadItems(deps, {
      spaceId: input.spaceId,
      botId: input.botId,
      memberUserId: input.memberUserId,
      includeDone: false,
    }),
    listSchedulesFromTool(deps, {
      spaceId: input.spaceId,
      botId: input.botId,
      visible: input.visible,
      ...(input.groupThreadId ? { groupThreadId: input.groupThreadId } : {}),
    }),
    deps.prisma.taughtSkill.findMany({
      where: {
        spaceId: input.spaceId,
        botId: input.botId,
        status: "saved",
        ...taughtSkillVisibleWhere(input.memberUserId ?? null),
      },
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
      select: { id: true, name: true, goal: true, status: true },
    }),
    listAgentSkillRecords(
      deps.prisma,
      {
        spaceId: input.spaceId,
        userId: input.userId,
      },
      false,
    ),
  ]);

  return {
    guidance: TASK_CATALOG_GUIDANCE,
    tasks: tasks.map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      notes: task.notes,
      source: "scratchpad",
    })),
    routines: schedules.routines,
    ...(schedules.note ? { routinesNote: schedules.note } : {}),
    taughtSkills: taughtSkills.map((skill) => ({
      id: skill.id,
      name: skill.name,
      goal: skill.goal,
      status: skill.status,
      source: "taught_skill",
    })),
    skills: skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      source: skill.source,
      readOnly: skill.readOnly,
    })),
  };
}
