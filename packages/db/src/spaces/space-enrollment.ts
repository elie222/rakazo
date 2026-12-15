import { randomUUID } from "node:crypto";
import { ClientError } from "@rakazo/core";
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
import { requireSpaceOwner } from "./space-members.js";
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
        const space = await tx.space.findUnique({
          where: { id: spaceId },
          select: {
            organizationId: true,
            name: true,
            isDefault: true,
            deletingAt: true,
            pausedAt: true,
            enrollOrganizationMembers: true,
          },
        });
        if (!space || space.deletingAt || space.pausedAt) throw new SpaceNotFoundError();
        const { organizationId } = space;
        await lockOrganizationMembers(tx, organizationId);
        await lockSpaceDeletion(tx, spaceId);
        await requireSpaceOwner(tx, input);
        // The serializable snapshot may predate a wait for the advisory locks. A role change
        // during that wait must force a retry, especially a removal that made someone a guest.
        const full = await tx.$queryRaw<
          Array<{ userId: string; role: string; spaces: number; enrolled: boolean }>
        >`
          SELECT m."userId", m.role, roster.spaces, roster.enrolled
          FROM "member" m
          CROSS JOIN LATERAL (
            SELECT count(*)::int AS spaces, coalesce(bool_or("spaceId" = ${spaceId}), false) AS enrolled
            FROM space_members
            WHERE "organizationId" = m."organizationId" AND "userId" = m."userId"
          ) roster
          WHERE m."organizationId" = ${organizationId} AND m.role <> ${GUEST_ROLE}
            AND (${enabled} OR m."userId" = ${userId})
          ORDER BY m."userId" FOR UPDATE OF m
        `;
        const actor = full.find((member) => member.userId === userId);
        if (!actor || organizationRole(actor.role) === "member")
          throw new OrganizationAdminRequiredError();
        if (space.isDefault || space.name !== input.spaceName)
          throw new SpaceEnrollmentUnavailableError();
        // Replaying a save must not re-add someone who left or was removed.
        if (space.enrollOrganizationMembers === enabled) return null;
        await tx.space.update({
          where: { id: spaceId },
          data: { enrollOrganizationMembers: enabled },
        });
        if (!enabled) return [];
        const missing = full.filter((member) => !member.enrolled);
        if (missing.some((member) => member.spaces >= MAX_SPACES_PER_MEMBER))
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
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
}
