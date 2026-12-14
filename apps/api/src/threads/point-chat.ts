import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  ChatMovedError,
  SpaceDeletionInProgressError,
  spaceIsShared,
  spaceTakesWork,
} from "@rakazo/db";

export class PointSourcesNeedPrivateChatError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "Things picked on screen can only be sent to your own chat with a bot.");
  }
}

type PointUpload = { botId: string; groupId?: string; expectedThreadId?: string };

export function assertPointUpload(
  db: Pick<Prisma.TransactionClient, "spaceMember" | "thread">,
  actor: Pick<Actor, "spaceId" | "userId">,
  input: PointUpload,
) {
  if (!input.expectedThreadId || input.groupId) throw new PointSourcesNeedPrivateChatError();
  return assertPointChat(db, actor, input.botId, input.expectedThreadId);
}

export async function lockPointUpload(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  input: PointUpload,
  memberUserId: string | null,
) {
  if (!(await spaceTakesWork(tx, actor.spaceId))) throw new SpaceDeletionInProgressError();
  if ((await assertPointUpload(tx, actor, input)) !== memberUserId) throw new ChatMovedError();
}

export async function assertPointChat(
  db: Pick<Prisma.TransactionClient, "spaceMember" | "thread">,
  actor: Pick<Actor, "spaceId" | "userId">,
  botId: string,
  threadId: string,
) {
  const { spaceId, userId } = actor;
  const thread = await db.thread.findUnique({
    where: {
      id: threadId,
      spaceId,
      OR: [
        { botId, memberUserId: null },
        { memberBotId: botId, memberUserId: userId },
      ],
    },
    select: { memberUserId: true },
  });
  if (
    !thread ||
    !(await db.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId, userId } },
      select: { userId: true },
    }))
  )
    throw new PointSourcesNeedPrivateChatError();
  if (
    thread.memberUserId === userId ||
    (thread.memberUserId === null && !(await spaceIsShared(db, spaceId)))
  )
    return thread.memberUserId;
  throw new PointSourcesNeedPrivateChatError();
}
