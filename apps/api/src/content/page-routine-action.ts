import type { Actor, PageRoutineAction } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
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
    routine.memberUserId !== page.memberUserId
  )
    throw new IsolationError();

  const thread = await prisma.thread.findFirst({
    where: { id: target.threadId, spaceId: actor.spaceId, groupId: null },
    select: { memberUserId: true },
  });
  if (!thread || thread.memberUserId !== page.memberUserId) throw new IsolationError();
  return target;
}

/** Do not queue a run for a page or routine edited while its confirmation was open. */
export async function lockPageRoutineAction(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: PageRoutineAction & { updatedAt: string },
) {
  const [unchanged] = await tx.$queryRaw<{ id: string }[]>`
    SELECT r.id
    FROM pages p
    JOIN routines r ON r."botId" = p."botId" AND r."spaceId" = p."spaceId"
    WHERE p.id = ${input.pageId} AND p."spaceId" = ${actor.spaceId}
      AND p."userId" = ${actor.userId} AND p."groupId" IS NULL
      AND p."currentVersion" = ${input.version}
      AND r.id = ${input.routineId} AND r."userId" = ${actor.userId}
      AND r."memberUserId" IS NOT DISTINCT FROM p."memberUserId"
      AND r."updatedAt" = ${new Date(input.updatedAt)}
    FOR SHARE OF p, r
  `;
  if (!unchanged)
    throw new ClientError(
      "CONFLICT",
      "The page or routine changed. Review it again before running.",
    );
}
