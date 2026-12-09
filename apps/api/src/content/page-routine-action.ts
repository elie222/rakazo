import { createHash } from "node:crypto";
import { stableStringify } from "@rakazo/adapters";
import type { Actor, PageRoutineAction } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient, Routine } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import type { RouterContext } from "../routes/context.js";
import { routineRunNowTarget } from "../routines/routines.js";

/** Page actions only run the owner's routines in the same bot chat as the current Page. */
export async function pageRoutineTarget(
  prisma: PrismaClient,
  repos: RouterContext["repos"],
  actor: Actor,
  input: PageRoutineAction,
) {
  const page = await prisma.page.findFirst({
    where: { id: input.pageId, spaceId: actor.spaceId, userId: actor.userId, groupId: null },
    select: { botId: true, memberUserId: true, currentVersion: true },
  });
  if (!page?.botId) throw new IsolationError();
  if (page.currentVersion !== input.version)
    throw new ClientError("CONFLICT", "The page changed. Reopen it before running a routine.");

  const target = await routineRunNowTarget(prisma, repos, actor, input.routineId);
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

export function pageRoutineRevision(
  routine: Pick<Routine, keyof typeof configuration>,
  threadId: string,
) {
  const config = Object.keys(configuration).map((key) => {
    const value = routine[key as keyof typeof configuration];
    return value instanceof Date ? value.toISOString() : (value ?? null);
  });
  return createHash("sha256")
    .update(stableStringify([threadId, ...config]))
    .digest("hex");
}

/** Do not queue a run for a page or routine edited while its confirmation was open. */
export async function lockPageRoutineAction(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: PageRoutineAction & { revision: string },
  threadId: string,
) {
  const [locked] = await tx.$queryRaw<{ id: string }[]>`
    SELECT r.id
    FROM pages p
    JOIN routines r ON r."botId" = p."botId" AND r."spaceId" = p."spaceId"
    JOIN threads t ON t.id = ${threadId} AND t."spaceId" = p."spaceId" AND COALESCE(t."memberBotId", t."botId") = p."botId"
    WHERE p.id = ${input.pageId} AND p."spaceId" = ${actor.spaceId}
      AND p."userId" = ${actor.userId} AND p."groupId" IS NULL
      AND p."currentVersion" = ${input.version}
      AND r.id = ${input.routineId} AND r."userId" = ${actor.userId}
      AND (r."memberUserId" IS NULL OR r."memberUserId" = p."memberUserId")
      AND t."groupId" IS NULL AND t."memberUserId" IS NOT DISTINCT FROM p."memberUserId"
    FOR SHARE OF p, r, t
  `;
  const current = locked
    ? await tx.routine.findUnique({ where: { id: locked.id }, select: configuration })
    : null;
  if (!current || pageRoutineRevision(current, threadId) !== input.revision)
    throw new ClientError(
      "CONFLICT",
      "The page or routine changed. Review it again before running.",
    );
}
