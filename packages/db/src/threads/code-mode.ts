import { CodeModeActivity } from "@rakazo/contracts";
import { z } from "zod";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { contentEncryptionOf } from "../encryption/content-encryption.js";

export const RoutineScriptInfo = z.object({
  generation: z.number(),
  writtenBy: z.string().optional(),
  replay: z.boolean(),
  quiet: z.boolean(),
});
export type RoutineScriptInfo = z.infer<typeof RoutineScriptInfo>;
export type SavedRoutineScript = { source: string; info: RoutineScriptInfo };

/** Drops the scripts saved in these chats, or only those saved before a date. */
export function retireRoutineScripts(
  tx: Prisma.TransactionClient,
  threadIds: string[],
  before?: Date,
) {
  return tx.task.updateMany({
    where: {
      threadId: { in: threadIds },
      routineScript: { not: null },
      createdAt: { lt: before },
    },
    data: { routineScript: null, routineScriptInfo: Prisma.DbNull },
  });
}

export const SCRIPT_RETENTION_MS = 7 * 86400000;
const records = z.array(CodeModeActivity.extend({ runId: z.string() }));
export function parseCodeModeActivity(text: string | null) {
  if (!text) return [];
  return records.parse(JSON.parse(text));
}

// One writer per run lease. Load previous attempts only on the first script.
export function codeModeRecorder(
  prisma: PrismaClient,
  run: { id: string; taskId: string; threadId: string; userId: string; spaceId: string },
  leaseOwner: string,
  leaseFence: number,
) {
  const { taskId, userId, spaceId, threadId, id: runId } = run;
  const where = {
    id: taskId,
    userId,
    spaceId,
    threadId,
    runs: { some: { id: runId, leaseOwner, leaseFence } },
  };
  let items: z.infer<typeof records> | undefined;
  return async (entry: CodeModeActivity) => {
    if (!contentEncryptionOf(prisma)?.ring.encryptWrites) return;
    if (!items) {
      const task = await prisma.task.findFirst({ where, select: { codeModeActivity: true } });
      if (!task) return;
      items = parseCodeModeActivity(task.codeModeActivity);
    }
    items = [...items, { ...entry, runId }].slice(-32);
    // Matches nothing once another worker took the run over; that worker records its own calls.
    await prisma.task.updateMany({ where, data: { codeModeActivity: JSON.stringify(items) } });
  };
}

export function privateRoutineRunWhere(
  { spaceId, userId }: { spaceId: string; userId: string },
  botId: string,
) {
  return {
    routine: {
      spaceId,
      userId,
      botId,
      bot: { conversationMode: "private" },
      OR: [{ threadId: null }, { thread: { groupId: null } }],
    },
    thread: { spaceId, userId, groupId: null, memberBotId: botId, memberUserId: userId },
  };
}

// Require a surviving message in a personal thread and the original run owner.
export async function readCodeModeActivity(
  prisma: PrismaClient,
  owner: { spaceId: string; userId: string },
  messageId: string,
  threadId: string,
) {
  const { spaceId, userId } = owner;
  const message = await prisma.message.findFirst({
    where: { id: messageId, threadId, thread: { spaceId, userId, groupId: null } },
    select: { runId: true, thread: { select: { memberBotId: true } } },
  });
  if (!message?.runId) return [];
  const run = await prisma.run.findFirst({
    where: {
      id: message.runId,
      spaceId,
      userId,
      threadId,
      OR: [
        { trigger: { not: "routine" } },
        ...(message.thread.memberBotId
          ? [
              {
                botId: message.thread.memberBotId,
                ...privateRoutineRunWhere(owner, message.thread.memberBotId),
              },
            ]
          : []),
      ],
      task: { createdAt: { gte: new Date(Date.now() - SCRIPT_RETENTION_MS) } },
    },
    select: { task: { select: { codeModeActivity: true } } },
  });
  return parseCodeModeActivity(run?.task.codeModeActivity ?? null)
    .filter((record) => record.runId === message.runId)
    .map(({ runId, ...entry }) => entry);
}
