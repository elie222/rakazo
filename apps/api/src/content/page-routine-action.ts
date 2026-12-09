import { createHash } from "node:crypto";
import { stableStringify } from "@rakazo/adapters";
import type { Actor, PageRoutineAction } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient, Routine } from "@rakazo/db";
import { IsolationError, TransactionConflictError } from "@rakazo/db";
import type { RouterContext } from "../routes/context.js";
import { routineRunNowTarget } from "../routines/routines.js";

/**
 * Page actions only run the owner's routines in the same bot chat as the current Page.
 * `replay` skips the Page version check so a retried request can still find the run it already
 * started; a new run is only queued under `lockPageRoutineAction`, which checks the version.
 */
export async function pageRoutineTarget(
  prisma: PrismaClient,
  repos: RouterContext["repos"],
  actor: Actor,
  input: PageRoutineAction,
  { replay = false }: { replay?: boolean } = {},
) {
  const page = await prisma.page.findFirst({
    where: {
      id: input.pageId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      groupId: null,
      visibility: "private",
    },
    select: { botId: true, memberUserId: true, currentVersion: true },
  });
  if (!page?.botId) throw new IsolationError();
  if (!replay && page.currentVersion !== input.version)
    throw new ClientError("CONFLICT", "The page changed. Reopen it before running a routine.");

  const saved = await prisma.routine.findFirst({
    where: {
      botId: page.botId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      OR: [{ pageActionId: input.routineId }, { id: input.routineId, pageActionId: null }],
    },
    select: { id: true },
  });
  if (!saved) throw new IsolationError();
  const target = await routineRunNowTarget(prisma, repos, actor, saved.id);
  const { routine } = target;
  if (
    target.botId !== page.botId ||
    routine.userId !== actor.userId ||
    (routine.memberUserId !== null && routine.memberUserId !== page.memberUserId)
  )
    throw new IsolationError();

  const thread = await prisma.thread.findFirst({
    where: {
      id: target.threadId,
      spaceId: actor.spaceId,
      groupId: null,
      OR: [{ botId: page.botId }, { memberBotId: page.botId }],
    },
    select: { memberUserId: true },
  });
  if (!thread || thread.memberUserId !== page.memberUserId) throw new IsolationError();
  if (routine.computerPromptHash)
    throw new ClientError("BAD_REQUEST", "Open Routines to run this on your computer.");
  return target;
}

const configuration = {
  name: true,
  prompt: true,
  threadId: true,
  memberUserId: true,
  crons: true,
  timezone: true,
  active: true,
  notify: true,
  inChat: true,
  rememberItems: true,
  computerPromptHash: true,
  webhookEnabled: true,
  githubEnabled: true,
  messageProvider: true,
  emailSenders: true,
  eventFilters: true,
  modelProvider: true,
  modelId: true,
  thinkingLevel: true,
  watch: true,
  endsAt: true,
} as const satisfies Prisma.RoutineSelect;

/** `prompt` is the text the run is queued with, after the skills it names are written in. */
export function pageRoutineRevision(
  routine: Pick<Routine, keyof typeof configuration>,
  threadId: string,
  prompt: string,
) {
  const config = Object.keys(configuration).map((key) => {
    const value = routine[key as keyof typeof configuration];
    return value instanceof Date ? value.toISOString() : (value ?? null);
  });
  return createHash("sha256")
    .update(stableStringify([threadId, prompt, ...config]))
    .digest("hex");
}

/** Do not queue a run for a page or routine edited while its confirmation was open. */
export async function lockPageRoutineAction(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: PageRoutineAction & { revision: string },
  { botId, threadId, prompt }: { botId: string; threadId: string; prompt: string },
) {
  // Mode changes lock the thread before the bot. Deletion does the reverse, so never
  // wait for the bot while holding the thread it may be about to delete.
  const [thread] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM threads WHERE id = ${threadId} AND "spaceId" = ${actor.spaceId}
    FOR KEY SHARE
  `;
  if (!thread) throw new IsolationError();
  const [bot] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM bots WHERE id = ${botId} AND "spaceId" = ${actor.spaceId} AND "archivedAt" IS NULL
    FOR SHARE SKIP LOCKED
  `;
  if (!bot) throw new TransactionConflictError("The bot is changing. Try again.");

  const [locked] = await tx.$queryRaw<{ id: string }[]>`
    SELECT r.id
    FROM pages p
    JOIN routines r ON r."botId" = p."botId" AND r."spaceId" = p."spaceId"
    JOIN threads t ON t.id = ${threadId} AND t."spaceId" = p."spaceId" AND COALESCE(t."memberBotId", t."botId") = p."botId"
    WHERE p.id = ${input.pageId} AND p."spaceId" = ${actor.spaceId}
      AND p."userId" = ${actor.userId} AND p."groupId" IS NULL AND p.visibility = 'private'
      AND p."botId" = ${botId} AND p."currentVersion" = ${input.version}
      AND r.id = ${input.routineId} AND r."userId" = ${actor.userId}
      AND (r."memberUserId" IS NULL OR r."memberUserId" = p."memberUserId")
      AND t."groupId" IS NULL AND t."memberUserId" IS NOT DISTINCT FROM p."memberUserId"
    FOR SHARE OF p, r
  `;
  const current = locked
    ? await tx.routine.findUnique({ where: { id: locked.id }, select: configuration })
    : null;
  if (!current || pageRoutineRevision(current, threadId, prompt) !== input.revision)
    throw new ClientError(
      "CONFLICT",
      "The page or routine changed. Review it again before running.",
    );
}
