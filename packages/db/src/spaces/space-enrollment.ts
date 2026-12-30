import { randomUUID } from "node:crypto";
import { ClientError } from "@rakazo/core";
import { recordAuditEventInTransaction } from "../account/audit-events.js";
import { GUEST_ROLE } from "../billing/billing.js";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { withTransactionRetry } from "../database/transaction-retry.js";
import {
  lockOrganizationMembers,
  OrganizationAdminRequiredError,
  organizationRole,
} from "./organization-members.js";
import type { SpaceRef } from "./space-members.js";
import { PointAskSharingError, requireSpaceOwner } from "./space-members.js";
import {
  lockSpaceDeletion,
  MAX_SPACES_PER_MEMBER,
  SpaceLimitError,
  SpaceNotFoundError,
} from "./spaces.js";

class SpaceEnrollmentUnavailableError extends ClientError {
  constructor() {
    super("CONFLICT", "Choose a dedicated Space and check its name before sharing.");
  }
}

export async function setSpaceEnrollment(
  prisma: PrismaClient,
  input: SpaceRef & { spaceName: string; enabled: boolean },
) {
  const { spaceId, userId, enabled } = input;
  return withTransactionRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const target = await tx.space.findUnique({
          where: { id: spaceId },
          select: { organizationId: true },
        });
        if (!target) throw new SpaceNotFoundError();
        const { organizationId } = target;
        await lockOrganizationMembers(tx, organizationId);
        await lockSpaceDeletion(tx, spaceId);
        await requireSpaceOwner(tx, input);
        const [space] = await tx.$queryRaw<
          Array<{
            name: string;
            sharedPointAskGrant: string | null;
            isDefault: boolean;
            enrollOrganizationMembers: boolean;
          }>
        >`
          SELECT name, "sharedPointAskGrant", "isDefault", "enrollOrganizationMembers" FROM spaces
          WHERE id = ${spaceId} AND "organizationId" = ${organizationId}
            AND "deletingAt" IS NULL AND "pausedAt" IS NULL FOR UPDATE
        `;
        if (!space) throw new SpaceNotFoundError();
        if (enabled && space.sharedPointAskGrant) throw new PointAskSharingError();
        const full = await tx.$queryRaw<Array<{ userId: string; role: string }>>`
          SELECT m."userId", m.role FROM "member" m
          JOIN "user" u ON u.id = m."userId" AND u."deactivatedAt" IS NULL
          WHERE m."organizationId" = ${organizationId} AND m.role <> ${GUEST_ROLE}
            AND (${enabled} OR m."userId" = ${userId})
          ORDER BY m."userId" FOR UPDATE OF m FOR SHARE OF u
        `;
        const actor = full.find((member) => member.userId === userId);
        if (!actor || (enabled && organizationRole(actor.role) === "member"))
          throw new OrganizationAdminRequiredError();
        if (space.isDefault || space.name !== input.spaceName)
          throw new SpaceEnrollmentUnavailableError();
        // Replaying a save must not re-add someone who left or was removed.
        if (space.enrollOrganizationMembers === enabled) return null;
        // Future members need a private Space. Paused Spaces can resume without another save.
        if (enabled) {
          const shared = await tx.space.count({
            where: { organizationId, enrollOrganizationMembers: true },
          });
          if (shared >= MAX_SPACES_PER_MEMBER - 1) throw new SpaceLimitError();
        }
        await tx.space.update({
          where: { id: spaceId },
          data: { enrollOrganizationMembers: enabled },
        });
        await recordAuditEventInTransaction(tx, {
          action: enabled ? "space.enrollment.enabled" : "space.enrollment.disabled",
          actor: { type: "user", id: userId },
          spaceId,
          target: { type: "space", id: spaceId, label: space.name },
        });
        if (!enabled) return [];
        // A separate read-committed statement sees manual additions that committed while
        // the member locks above were waiting. Those locks protect the count through insertion.
        const counts = await tx.$queryRaw<
          Array<{ userId: string; spaces: number; enrolled: boolean }>
        >`
          SELECT "userId", count(*)::int AS spaces, bool_or("spaceId" = ${spaceId}) AS enrolled
          FROM space_members WHERE "organizationId" = ${organizationId} GROUP BY "userId"
        `;
        const byUser = new Map(counts.map((row) => [row.userId, row]));
        const missing = full.filter((member) => !byUser.get(member.userId)?.enrolled);
        if (
          missing.some(
            (member) => (byUser.get(member.userId)?.spaces ?? 0) >= MAX_SPACES_PER_MEMBER,
          )
        )
          throw new SpaceLimitError();
        await tx.spaceMember.createMany({
          skipDuplicates: true,
          data: missing.map((member) => ({
            id: randomUUID(),
            organizationId,
            spaceId,
            userId: member.userId,
            role: "member",
            createdAt: new Date(),
          })),
        });
        return missing.map((member) => member.userId);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    ),
  );
}
