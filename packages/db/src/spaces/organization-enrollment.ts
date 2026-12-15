import { emailMatchesAllowedDomains } from "@rakazo/core";
import type { AuditEventInput, AuditEventTx } from "../account/audit-events.js";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { withTransactionRetry } from "../database/transaction-retry.js";
import {
  addOrganizationMember,
  lockOrganizationJoin,
  normalizeEmail,
} from "./organization-members.js";

/** Only during first workspace setup. An existing membership (even a guest) is never changed. */
export async function enrollOrganizationMember(
  prisma: PrismaClient,
  input: {
    organizationId: string;
    userId: string;
    email: string;
    source: "oidc" | "scim";
    recordAudit: (tx: AuditEventTx, event: AuditEventInput) => Promise<void>;
  },
) {
  const { organizationId, userId, email, source } = input;
  return withTransactionRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const domains = await lockOrganizationJoin(tx, organizationId, input);
        if (!domains || !emailMatchesAllowedDomains(email, domains)) return false;
        const user = await tx.user.findUnique({
          where: { id: userId },
          select: { email: true, emailVerified: true, deactivatedAt: true },
        });
        if (!user?.emailVerified || user.deactivatedAt || user.email !== email) return false;
        if (source === "scim") {
          const provisioned = await tx.scimUser.findMany({
            where: {
              userId,
              active: true,
              connectionId: "directory",
            },
            select: { primaryEmail: true },
          });
          if (
            !provisioned.some(
              (entry) => normalizeEmail(entry.primaryEmail) === normalizeEmail(email),
            )
          )
            return false;
        }
        if (
          await tx.member.findUnique({
            where: { organizationId_userId: { organizationId, userId } },
            select: { id: true },
          })
        )
          return false;
        const joined = await addOrganizationMember(tx, organizationId, input, "member");
        await tx.invitation.updateMany({
          where: { organizationId, email: normalizeEmail(email), status: "pending" },
          data: { status: "canceled" },
        });
        await input.recordAudit(tx, {
          action: "organization.member.joined",
          actor: { type: "system", label: source },
          organizationId,
          target: { type: "user", id: userId },
        });
        return joined;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
}
