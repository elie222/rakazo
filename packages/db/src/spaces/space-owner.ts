import { isOwnerRole } from "../billing/billing.js";
import type { PrismaClient } from "../database/client.js";
import type { SpaceRef } from "./space-members.js";

export async function isSpaceOwner(
  db: Pick<PrismaClient, "spaceMember">,
  ref: SpaceRef,
): Promise<boolean> {
  const membership = await db.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: ref.spaceId, userId: ref.userId } },
    select: { role: true },
  });
  return Boolean(membership?.role && isOwnerRole(membership.role));
}
