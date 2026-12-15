import { emailMatchesAllowedDomains } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { AuditEventInput, AuditEventTx } from "../account/audit-events.js";
import { bootstrapUserSpace, spaceCreationOptions } from "../account/bootstrap-user.js";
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
  const result = await withTransactionRetry(() =>
    prisma.$transaction(
      async (tx) => {
        // Directory updates lock the SCIM row before reconciling the account.
        // lockOrganizationJoin already takes a shared lock on the account.
        if (source === "scim") {
          const [provisioned] = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM scim_users WHERE "userId" = ${userId} AND active
              AND "connectionId" = 'directory' AND lower(trim("primaryEmail")) = ${normalizeEmail(email)}
            FOR SHARE
          `;
          if (!provisioned) return { skipped: "directory_mismatch" };
        }
        const domains = await lockOrganizationJoin(tx, organizationId, input);
        if (!domains) return { skipped: "organization_unavailable" };
        if (!emailMatchesAllowedDomains(email, domains)) return { skipped: "domain_mismatch" };
        // A second sign-in can have passed the session hook before the first one committed.
        // Read again after the membership lock, even if an admin has since removed the person.
        if (await tx.spaceMember.findFirst({ where: { userId }, select: { id: true } }))
          return { skipped: "workspace_exists" };
        const [user] = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM "user" WHERE id = ${userId} AND email = ${email}
            AND "emailVerified" AND "deactivatedAt" IS NULL FOR SHARE
        `;
        if (!user) return { skipped: "account_ineligible" };
        if (
          await tx.member.findUnique({
            where: { organizationId_userId: { organizationId, userId } },
            select: { id: true },
          })
        )
          return { skipped: "membership_exists" };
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
          return { skipped: "invitation_pending" };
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
      {
        ...spaceCreationOptions(prisma, 2),
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      },
    ),
  );
  if (typeof result !== "object" || !("skipped" in result)) return result;
  getLogger().info("organization.enrollment.skipped", {
    "enrollment.source": source,
    "enrollment.reason": result.skipped,
  });
  return false;
}
