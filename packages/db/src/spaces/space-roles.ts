import { isOwnerRole } from "../billing/billing.js";
import type { PrismaClient } from "../database/client.js";

/** Splits the caller's memberships across `spaceIds` into owner spaces and non-owner member spaces. */
export async function partitionUserSpaceRoles(
  prisma: PrismaClient,
  spaceIds: string[],
  userId: string,
  fallbackRole: "owner" | "member",
): Promise<{ ownerSpaceIds: string[]; memberSpaceIds: string[] }> {
  const memberships =
    typeof prisma.spaceMember?.findMany === "function"
      ? await prisma.spaceMember.findMany({
          where: { spaceId: { in: spaceIds }, userId },
          select: { spaceId: true, role: true },
        })
      : spaceIds.map((spaceId) => ({ spaceId, role: fallbackRole }));
  const ownerSpaceIds = memberships.filter((m) => isOwnerRole(m.role)).map((m) => m.spaceId);
  const memberSpaceIds = memberships.filter((m) => !isOwnerRole(m.role)).map((m) => m.spaceId);
  return { ownerSpaceIds, memberSpaceIds };
}
