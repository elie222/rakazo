import { emailMatchesAllowedDomains } from "@rakazo/core";
import type { AuditEventInput, AuditEventTx } from "../account/audit-events.js";
import { bootstrapUserSpace } from "../account/bootstrap-user.js";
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
        // A second sign-in can have passed the session hook before the first one committed.
        // Read again after the membership lock, even if an admin has since removed the person.
        if (await tx.spaceMember.findFirst({ where: { userId }, select: { id: true } }))
          return false;
        const [user] = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM "user" WHERE id = ${userId} AND email = ${email}
            AND "emailVerified" AND "deactivatedAt" IS NULL FOR SHARE
        `;
        if (!user) return false;
        if (source === "scim") {
          const [provisioned] = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM scim_users WHERE "userId" = ${userId} AND active
              AND "connectionId" = 'directory' AND lower(trim("primaryEmail")) = ${normalizeEmail(email)}
            FOR SHARE
          `;
          if (!provisioned) return false;
        }
        if (
          await tx.member.findUnique({
            where: { organizationId_userId: { organizationId, userId } },
            select: { id: true },
          })
        )
          return false;
        // Leave a live invitation and its chosen role for the recipient to accept.
        if (
          await tx.invitation.findFirst({
            where: {
              organizationId,
              email: normalizeEmail(email),
              status: "pending",
              expiresAt: { gt: new Date() },
            },
            select: { id: true },
          })
        )
          return false;
        // Record this before seeding encrypted memory. A failed audit must not allocate
        // keys for Spaces that will roll back. A later join failure rolls back the audit too.
        await input.recordAudit(tx, {
          action: "organization.member.joined",
          actor: { type: "system", label: source },
          organizationId,
          target: { type: "user", id: userId },
        });
        // First sign-in is gated by workspace membership. Roll both writes back together
        // so failed enrollment can retry without re-enrolling people after removal.
        await bootstrapUserSpace(tx, { id: userId });
        return addOrganizationMember(tx, organizationId, input, "member");
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    ),
  );
}
