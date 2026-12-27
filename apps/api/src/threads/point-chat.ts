import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  ChatMovedError,
  GUEST_ROLE,
  SpaceDeletionInProgressError,
  spaceTakesWork,
} from "@rakazo/db";

export class PointSourcesNeedPrivateChatError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "Things picked on screen can only be sent to your own chat with a bot.");
  }
}

export type PointUpload = {
  pointSource?: boolean;
  botId: string;
  groupId?: string;
  expectedThreadId?: string;
  sharedPointAskGrant?: string;
};

export function assertPointUpload(
  db: Pick<Prisma.TransactionClient, "spaceMember" | "thread">,
  actor: Pick<Actor, "spaceId" | "userId">,
  input: PointUpload,
) {
  if (!input.expectedThreadId || input.groupId) throw new PointSourcesNeedPrivateChatError();
  return assertPointChat(db, actor, input.botId, input.expectedThreadId, input.sharedPointAskGrant);
}

export async function lockPointUpload(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  input: PointUpload,
  memberUserId: string | null,
) {
  if (!(await spaceTakesWork(tx, actor.spaceId))) throw new SpaceDeletionInProgressError();
  if (input.sharedPointAskGrant) {
    await lockSharedPointBot(tx, actor, input.botId);
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.expectedThreadId} AND "spaceId" = ${actor.spaceId} FOR SHARE`;
  }
  if ((await assertPointUpload(tx, actor, input)) !== memberUserId) throw new ChatMovedError();
}

// Take the bot before its thread. A mode switch must wait through commit.
export async function lockSharedPointBot(
  tx: Prisma.TransactionClient,
  { spaceId, userId }: Pick<Actor, "spaceId" | "userId">,
  botId: string,
) {
  const [runtime] = await tx.$queryRaw<Array<{ protected: boolean }>>`
    SELECT row_security_active('artifacts') AS protected, set_config('app.point_upload_user', ${userId}, true)`;
  if (!runtime?.protected) throw new PointSourcesNeedPrivateChatError();
  await tx.$queryRaw`SELECT id FROM bots WHERE id = ${botId} AND "spaceId" = ${spaceId} FOR SHARE`;
}

export async function assertPointChat(
  db: Pick<Prisma.TransactionClient, "spaceMember" | "thread">,
  actor: Pick<Actor, "spaceId" | "userId">,
  botId: string,
  threadId: string,
  sharedPointAskGrant?: string,
) {
  const { spaceId, userId } = actor;
  if (sharedPointAskGrant) {
    const shared = await db.thread.findUnique({
      where: {
        id: threadId,
        spaceId,
        botId,
        memberUserId: null,
        memberBotId: null,
        AND: { groupId: null },
        bot: { spaceId, conversationMode: "shared", archivedAt: null },
        space: {
          sharedPointAskGrant,
          enrollOrganizationMembers: false,
          pausedAt: null,
          deletingAt: null,
          memberships: {
            some: { userId, role: "owner", member: { role: { not: GUEST_ROLE } } },
            every: { userId },
          },
        },
      },
      select: { id: true },
    });
    if (!shared) throw new PointSourcesNeedPrivateChatError();
    return null;
  }
  const thread = await db.thread.findUnique({
    where: {
      id: threadId,
      spaceId,
      memberBotId: botId,
    },
    select: { memberUserId: true },
  });
  if (
    thread?.memberUserId !== userId ||
    !(await db.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId, userId } },
      select: { userId: true },
    }))
  )
    throw new PointSourcesNeedPrivateChatError();
  return userId;
}

export async function publishPointCrops(
  tx: Prisma.TransactionClient,
  userId: string,
  threadId: string,
  grant: string,
  artifacts: readonly { id: string; pointThreadId?: string | null }[],
) {
  const ids = artifacts.filter((file) => file.pointThreadId).map((file) => file.id);
  const published = await tx.artifact.updateMany({
    where: {
      id: { in: ids },
      pointGrantId: grant,
      pointThreadId: threadId,
      userId,
    },
    data: { pointPending: false },
  });
  if (published.count !== ids.length) throw new PointSourcesNeedPrivateChatError();
}
