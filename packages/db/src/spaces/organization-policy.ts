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

type OrganizationPolicyDb = Pick<PrismaClient, "space"> &
  Partial<Pick<PrismaClient, "$queryRaw" | "$connect">>;

export async function organizationPolicyForSpace(
  db: OrganizationPolicyDb,
  spaceId: string,
): Promise<OrganizationPolicy> {
  return cachedRead(db, `organizationPolicyForSpace:${spaceId}`, async () => {
    if (typeof db.$queryRaw === "function" && typeof db.$connect === "function") {
      const rows = await db.$queryRaw<OrganizationPolicy[]>`
        SELECT
          o."allowGuests",
          o."allowPersonalMcp",
          o."allowCustomApis",
          o."allowPersonalPlugins",
          o."allowPersonalModels",
          o."allowNeverAsk",
          o."allowPermanentApprovals"
        FROM spaces s
        JOIN organization o ON o.id = s."organizationId"
        WHERE s.id = ${spaceId}
        LIMIT 1
      `;
      if (rows[0]) return rows[0];
    }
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
