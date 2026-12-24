import type { OrganizationPolicy } from "@rakazo/contracts";
import { recordAuditEventInTransaction } from "../account/audit-events.js";
import type { PrismaClient } from "../database/client.js";
import { cachedRead } from "../database/read-cache.js";
import { lockOrganizationMembers, requireOrganizationManager } from "./organization-members.js";

export const organizationPolicySelect = {
  allowGuests: true,
  allowPersonalMcp: true,
  allowCustomApis: true,
  allowPersonalPlugins: true,
  allowPersonalModels: true,
  allowNeverAsk: true,
  allowPermanentApprovals: true,
} as const satisfies Record<keyof OrganizationPolicy, true>;

export async function organizationPolicyForSpace(
  db: Pick<PrismaClient, "space">,
  spaceId: string,
): Promise<OrganizationPolicy> {
  return cachedRead(db, `organizationPolicyForSpace:${spaceId}`, async () => {
    const { organization } = await db.space.findUniqueOrThrow({
      where: { id: spaceId },
      select: { organization: { select: organizationPolicySelect } },
    });
    return organization;
  });
}

export async function setOrganizationPolicy(
  prisma: PrismaClient,
  input: {
    userId: string;
    organizationId: string;
    key: keyof OrganizationPolicy;
    allowed: boolean;
  },
) {
  const { organizationId, userId, key, allowed } = input;
  return prisma.$transaction(async (tx) => {
    await lockOrganizationMembers(tx, organizationId);
    await requireOrganizationManager(tx, organizationId, userId);
    const changed = await tx.organization.updateMany({
      where: { id: organizationId, [key]: !allowed },
      data: { [key]: allowed },
    });
    if (!changed.count) return false;
    await recordAuditEventInTransaction(tx, {
      action: "organization.policy.changed",
      actor: { type: "user", id: userId },
      organizationId,
      target: { type: "organization", id: organizationId },
      metadata: { key, allowed },
    });
    return true;
  });
}
