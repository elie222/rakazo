import { inSpaceOrder } from "@rakazo/core";
import type { Prisma, PrismaClient } from "../database/client.js";
import { withTransactionRetry } from "../database/transaction-retry.js";
import { SpaceNotFoundError } from "./spaces.js";

/** A member's own Space order: the ones they placed, then the rest in the order they joined. */
export const spaceMemberOrder = [
  { position: { sort: "asc", nulls: "last" } },
  { createdAt: "asc" },
  { id: "asc" },
] satisfies Prisma.SpaceMemberOrderByWithRelationInput[];

export async function reorderSpacesForMember(
  prisma: PrismaClient,
  input: { userId: string; spaceIds: readonly string[] },
): Promise<void> {
  const { userId, spaceIds } = input;
  await withTransactionRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const memberships = await tx.spaceMember.findMany({
          where: { userId },
          orderBy: spaceMemberOrder,
          select: { spaceId: true, position: true },
        });
        const existing = new Set(memberships.map((membership) => membership.spaceId));
        if (spaceIds.some((spaceId) => !existing.has(spaceId))) throw new SpaceNotFoundError();
        const ordered = inSpaceOrder(
          memberships.map((membership) => ({
            id: membership.spaceId,
            position: membership.position,
          })),
          spaceIds,
        );
        await Promise.all(
          ordered.flatMap((membership, index) =>
            membership.position === index
              ? []
              : [
                  tx.spaceMember.update({
                    where: { spaceId_userId: { spaceId: membership.id, userId } },
                    data: { position: index },
                  }),
                ],
          ),
        );
      },
      { isolationLevel: "Serializable" },
    ),
  );
}
