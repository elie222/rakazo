import type { Prisma, PrismaClient } from "../database/client.js";
import { IsolationError } from "../database/scope.js";

/** An organization that is not being deleted: its default Space is not being torn down. */
export const LIVE_ORGANIZATION: Prisma.OrganizationWhereInput = {
  spaces: { some: { isDefault: true, deletingAt: null } },
};

/** The org role of someone who belongs to an organization only through Spaces they were invited to. */
export const GUEST_ROLE = "guest";

/** Better Auth stores roles as a comma-separated list. */
export function isOwnerRole(role: string): boolean {
  return role
    .split(",")
    .map((value) => value.trim())
    .includes("owner");
}

/** The oldest organization the user owns that is not being deleted, where their own Spaces live. */
export async function ownedOrganizationId(
  db: Pick<PrismaClient, "member">,
  userId: string,
): Promise<string> {
  const memberships = await db.member.findMany({
    where: { userId, organization: LIVE_ORGANIZATION },
    select: { organizationId: true, role: true },
    orderBy: { createdAt: "asc" },
  });
  const owned = memberships.find((membership) => isOwnerRole(membership.role));
  if (!owned) throw new IsolationError();
  return owned.organizationId;
}
