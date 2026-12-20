import type { Prisma } from "../database/client.js";
import { requireSpaceOwner } from "../spaces/space-members.js";
import { lockSpaceForContentCreation } from "../spaces/spaces.js";

/** Locks a bot row for deletion and, for a member request, checks Space access under the Space lock. */
export async function lockBotForRemoval(
  tx: Prisma.TransactionClient,
  bot: { id: string; spaceId: string },
  member?: { spaceId: string; userId: string },
): Promise<{ id: string; webhookSecretId: string | null; userId: string } | null> {
  if (member) await lockSpaceForContentCreation(tx, member);
  const [locked] = await tx.$queryRaw<
    Array<{ id: string; webhookSecretId: string | null; userId: string }>
  >`
    SELECT id, "webhookSecretId", "userId"
    FROM bots
    WHERE id = ${bot.id} AND "spaceId" = ${bot.spaceId}
    FOR UPDATE
  `;
  if (!locked) return null;
  if (member && locked.userId !== member.userId) await requireSpaceOwner(tx, member);
  return locked;
}
