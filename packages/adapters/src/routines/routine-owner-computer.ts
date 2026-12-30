import { createHash } from "node:crypto";
import { botAllowsUserComputer } from "@rakazo/contracts";
import {
  expandSkillReferencesInPrompt,
  formatSkillRunPrompt,
  promptInvokesSkill,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { advisoryLock, routineComputerLock } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { parsePlaybook } from "../bots/teaching-session.js";
import { listAgentSkillRecords } from "../tools/skill-tools.js";
import { routineTaskInstructions } from "./routine-watch.js";

function promptFingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * What turning on "Use my computer" approves: the routine's prompt exactly as the owner saw it.
 */
export function routineComputerFingerprint(prompt: string): string {
  return promptFingerprint(prompt);
}

/**
 * Held while turning "Use my computer" on, from the pairing check to the write. The trigger that
 * clears approvals when the owner pairs or unpairs a computer takes the same lock
 * (`pg_advisory_xact_lock(hashtext('routine_computer'), hashtext("userId"))`), so a device change
 * either lands first and the check sees it, or waits and clears the approval after it is written.
 */
export function lockOwnerComputerApproval(tx: Prisma.TransactionClient, userId: string) {
  return advisoryLock(tx, routineComputerLock(userId));
}

/** Why a routine can't use its owner's computer. */
export type OwnerComputerRefusal = "other_owner" | "group" | "bot_disabled" | "text_changed";

/**
 * The one rule for "Use my computer", checked when it is turned on, when the editor shows it and
 * when a run starts: the routine and its bot belong to whoever would get the computer, its chat is
 * no group, the bot is allowed to use the owner's computer, and the text matches what the owner
 * approved. Null when it may.
 */
export function ownerComputerRefusal(routine: {
  /** Whose computer it would use: the run's, the viewer's or the editor's user. */
  ownerId: string;
  userId: string;
  botUserId: string;
  groupThread: boolean;
  /** Whether the bot's own Permissions allow using the owner's computer. */
  botAllowsComputer: boolean;
  /** The approved fingerprint; undefined while it is being approved. */
  approved?: string | null;
  /** The fingerprint of the routine's prompt. */
  current: string | null;
}): OwnerComputerRefusal | null {
  if (routine.userId !== routine.ownerId || routine.botUserId !== routine.ownerId)
    return "other_owner";
  if (routine.groupThread) return "group";
  if (!routine.botAllowsComputer) return "bot_disabled";
  if (routine.current === null) return "text_changed";
  if (routine.approved !== undefined && routine.approved !== routine.current) return "text_changed";
  return null;
}

/**
 * Whether a routine run may use its owner's own computer: the owner turned it on for this routine
 * in the app and the run is this routine's, by its owner, in its bot (see ownerComputerRefusal).
 */
export async function routineRunUsesOwnerComputer(
  prisma: PrismaClient,
  run: {
    trigger: string;
    routineId: string | null;
    userId: string;
    botId: string;
    taskId: string;
    threadId: string;
  },
): Promise<boolean> {
  if (run.trigger !== "routine" || !run.routineId) return false;
  const routine = await prisma.routine.findUnique({
    where: { id: run.routineId },
    select: {
      spaceId: true,
      userId: true,
      botId: true,
      prompt: true,
      computerPromptHash: true,
      bot: { select: { userId: true, disabledBuiltinTools: true } },
    },
  });
  if (!routine?.computerPromptHash) return false;
  const [task, thread] = await Promise.all([
    prisma.run.findUnique({
      where: { taskId: run.taskId },
      select: { prompt: true, routinePromptLength: true, routinePromptSnapshot: true },
    }),
    prisma.thread.findUnique({ where: { id: run.threadId }, select: { groupId: true } }),
  ]);
  const taskInstructions = task
    ? task.routinePromptLength != null
      ? task.prompt.slice(0, task.routinePromptLength)
      : routineTaskInstructions(task.prompt)
    : null;
  let current = taskInstructions !== null ? promptFingerprint(taskInstructions) : null;
  // Manual "Run now" snapshots expand @skills (and optional taught-skill prefix) into task.prompt.
  if (
    task?.routinePromptSnapshot &&
    routine.prompt &&
    current !== routine.computerPromptHash &&
    promptFingerprint(routine.prompt) === routine.computerPromptHash
  ) {
    const skills = await listAgentSkillRecords(prisma, {
      spaceId: routine.spaceId,
      userId: routine.userId,
    });
    const expanded = expandSkillReferencesInPrompt(routine.prompt, skills);
    if (task.prompt === expanded) {
      current = routine.computerPromptHash;
    } else if (task.prompt.endsWith(`\n\n${expanded}`)) {
      const taught = await prisma.taughtSkill.findMany({
        where: {
          spaceId: routine.spaceId,
          botId: routine.botId,
          userId: routine.userId,
          status: "saved",
          OR: [
            { memberUserId: null },
            {
              memberUserId: routine.userId,
              space: { threads: { some: { id: run.threadId, memberUserId: routine.userId } } },
            },
          ],
        },
        select: { name: true, goal: true, playbook: true },
        orderBy: { id: "asc" },
      });
      const matched = taught.find((skill) =>
        promptInvokesSkill(routine.prompt, skill.name || skill.goal),
      );
      if (matched) {
        const expected = `${formatSkillRunPrompt(
          matched.name || matched.goal.slice(0, 80),
          parsePlaybook(matched.playbook),
        )}\n\n${expanded}`;
        if (task.prompt === expected) current = routine.computerPromptHash;
      }
    }
  }
  const refused =
    routine.botId !== run.botId
      ? "other_bot"
      : ownerComputerRefusal({
          ownerId: run.userId,
          userId: routine.userId,
          botUserId: routine.bot.userId,
          groupThread: !thread || thread.groupId !== null,
          botAllowsComputer: botAllowsUserComputer(routine.bot.disabledBuiltinTools),
          approved: routine.computerPromptHash,
          current,
        });
  if (refused) {
    // The switch is on but this run won't get the computer, so say why.
    getLogger().info("routine.owner_computer_refused", {
      "routine.id": run.routineId,
      "task.id": run.taskId,
      reason: refused,
    });
  }
  return refused === null;
}
