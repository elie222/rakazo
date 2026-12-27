import { randomUUID } from "node:crypto";
import type { Prisma } from "../database/client.js";
import { lockSpaceDeletion } from "./spaces.js";

// Under the organization membership lock, drain in-flight sends and invalidate
// consent in the same transaction as demotion. Keep the membership barrier
// even after departure. The remover cannot consent to sharing someone else's history.
export async function quarantinePointSpaces(
  tx: Prisma.TransactionClient,
  organizationId: string,
  userId: string,
) {
  const reserved = await tx.space.findMany({
    where: {
      organizationId,
      sharedPointAskGrant: { not: null },
      memberships: { some: { userId } },
    },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  for (const { id } of reserved) {
    await lockSpaceDeletion(tx, id);
    await tx.space.update({
      where: { id },
      data: { pausedAt: new Date(), sharedPointAskGrant: randomUUID() },
    });
  }
}
