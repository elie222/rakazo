import type { ByokTier } from "@rakazo/contracts";
import { isOwnerRole, publishOrganizationChange } from "@rakazo/db";
import { applyAccessGrants, createAccessGrant } from "../../auth/access-grants.js";
import { findAdminAccount } from "./account-target.js";
import type { AdminContext } from "./admin-command.js";

/** Creates an operator grant and applies it immediately when the account owns a single organization. */
export async function createAndApplyAdminGrant(
  { prisma, realtime }: Pick<AdminContext, "prisma" | "realtime">,
  email: string,
  grantInput: { freeMonths: number } | { creditCents: number },
  tier?: ByokTier,
) {
  const user = await findAdminAccount(prisma, email);
  const grant = await createAccessGrant(prisma, null, { email: user.email, ...grantInput }, tier);
  const memberships = await prisma.member.findMany({
    where: { userId: user.id, role: { contains: "owner" } },
    select: { organizationId: true, role: true },
  });
  const owned = memberships.filter((member) => isOwnerRole(member.role));
  const onlyOrganizationId = owned.length === 1 ? owned[0]?.organizationId : undefined;
  if (onlyOrganizationId) {
    await applyAccessGrants(prisma, {
      userId: user.id,
      email: user.email,
      organizationId: onlyOrganizationId,
    });
  }
  const applied = await prisma.accessGrant.findUniqueOrThrow({
    where: { id: grant.id },
    select: { appliedAt: true, organizationId: true },
  });
  const organizationId = applied.appliedAt ? applied.organizationId : null;
  if (organizationId) {
    await publishOrganizationChange(prisma, realtime, organizationId, [], { waitForPublish: true });
  }
  return { user, grant, applied, organizationId };
}
