import { randomUUID } from "node:crypto";
import type { Actor, OrganizationList } from "@rakazo/contracts";
import { OrganizationPolicySchema } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import {
  createOrganizationWithDefaultSpace,
  lockWorkspaceSetup,
  spaceCreationOptions,
} from "../account/bootstrap-user.js";
import { GUEST_ROLE, isOwnerRole, LIVE_ORGANIZATION as LIVE } from "../billing/billing.js";
import { advisoryLock, userOrganizationsLock } from "../database/advisory-locks.js";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { IsolationError } from "../database/scope.js";
import { withTransactionRetry } from "../database/transaction-retry.js";
import { organizationsWithUnread } from "../threads/unread-inbox-chats.js";
import { organizationRole } from "./organization-members.js";
import { organizationPolicySelect } from "./organization-policy.js";
import { hiddenPersonalOrganizationId } from "./personal-organization.js";
import {
  claimSpaceForDeletion,
  homeOrganizationId,
  lockOrganizationSpaces,
  normalizeSpaceName,
  SPACE_DELETION_CLAIM_TIMEOUT_MS,
  SpaceDeletionInProgressError,
} from "./spaces.js";

export const MAX_ORGANIZATIONS_PER_USER = 10;

export class OrganizationLimitError extends ClientError {
  constructor() {
    super("BAD_REQUEST", `You can have up to ${MAX_ORGANIZATIONS_PER_USER} organizations.`);
    this.name = "OrganizationLimitError";
  }
}

export class CannotDeleteLastOrganizationError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "Your only organization cannot be deleted");
    this.name = "CannotDeleteLastOrganizationError";
  }
}

export class SharedOrganizationError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "An organization with other members cannot be deleted");
    this.name = "SharedOrganizationError";
  }
}

const OWNER = { contains: "owner" };

/** Serializes one user's organization creates and deletes, so the cap and last-org rule hold. */
async function lockUserOrganizations(tx: Prisma.TransactionClient, userId: string) {
  await advisoryLock(tx, userOrganizationsLock(userId));
}

export async function createOrganizationForUser(
  prisma: PrismaClient,
  input: { userId: string; name: string },
): Promise<{ id: string; name: string; defaultSpaceId: string }> {
  const name = normalizeSpaceName(input.name);
  const orgId = randomUUID();
  await withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      await lockUserOrganizations(tx, input.userId);
      await lockWorkspaceSetup(tx, input.userId);
      const owned = await tx.member.count({
        where: { userId: input.userId, role: OWNER, organization: LIVE },
      });
      if (owned >= MAX_ORGANIZATIONS_PER_USER) throw new OrganizationLimitError();
      await createOrganizationWithDefaultSpace(tx, {
        userId: input.userId,
        orgId,
        name,
        slug: `org-${randomUUID()}`,
      });
    }, spaceCreationOptions(prisma)),
  );
  return { id: orgId, name, defaultSpaceId: orgId };
}

/**
 * Every organization the user is a member of; only those they own can be managed. One they are
 * only a guest in stays out: its Spaces shared with them show with their own, and so does their
 * untouched sign-up organization once they belong to another, unless they are in it now.
 */
export async function listMemberOrganizations(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
): Promise<OrganizationList> {
  const [activeOrganizationId, hidden, listed, memberships, unread] = await Promise.all([
    homeOrganizationId(prisma, actor),
    hiddenPersonalOrganizationId(prisma, actor.userId),
    prisma.organization.findMany({
      where: { members: { some: { userId: actor.userId, role: { not: GUEST_ROLE } } }, ...LIVE },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        name: true,
        ...organizationPolicySelect,
        spaces: { where: { isDefault: true }, select: { id: true }, take: 1 },
        members: { where: { userId: actor.userId }, select: { role: true }, take: 1 },
      },
    }),
    prisma.spaceMember.findMany({
      where: { userId: actor.userId, space: { deletingAt: null } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        spaceId: true,
        space: { select: { pausedAt: true } },
        organizationId: true,
        role: true,
        member: { select: { role: true } },
      },
    }),
    organizationsWithUnread(prisma, actor.userId),
  ]);
  const organizations = listed.filter(
    (organization) => organization.id !== hidden || organization.id === activeOrganizationId,
  );
  const memberCounts = await prisma.member.groupBy({
    by: ["organizationId"],
    where: {
      organizationId: { in: organizations.map((organization) => organization.id) },
      role: { not: GUEST_ROLE },
    },
    _count: { _all: true },
  });
  const memberCount = new Map(memberCounts.map((row) => [row.organizationId, row._count._all]));
  return {
    activeOrganizationId,
    organizations: organizations.map((organization) => {
      const defaultSpaceId = organization.spaces[0]!.id;
      const own = memberships.filter((membership) => membership.organizationId === organization.id);
      // Guest Spaces appear alongside those of the active organization.
      const visible = memberships.filter((membership) =>
        membership.member.role === GUEST_ROLE
          ? organization.id === activeOrganizationId
          : membership.organizationId === organization.id,
      );
      const available = own.filter((membership) => !membership.space.pausedAt);
      const landing = available.length ? available : own;
      const role = organizationRole(organization.members[0]?.role ?? "member");
      return {
        id: organization.id,
        name: organization.name,
        // Another member's default Space is not theirs: they land in their own.
        defaultSpaceId:
          landing.find((membership) => membership.spaceId === defaultSpaceId)?.spaceId ??
          landing.find((membership) => isOwnerRole(membership.role))?.spaceId ??
          landing[0]?.spaceId ??
          defaultSpaceId,
        canManage: role === "owner",
        policy: role === "member" ? undefined : OrganizationPolicySchema.parse(organization),
        role,
        memberCount: memberCount.get(organization.id) ?? 0,
        hasUnread: unread.has(organization.id),
        spaceIds: visible.map((membership) => membership.spaceId),
        pausedSpaceIds: visible
          .filter((membership) => membership.space.pausedAt)
          .map((membership) => membership.spaceId),
      };
    }),
  };
}

export async function renameOrganization(
  prisma: PrismaClient,
  input: { userId: string; organizationId: string; name: string },
): Promise<{ id: string; name: string }> {
  const name = normalizeSpaceName(input.name);
  const { count } = await prisma.organization.updateMany({
    where: {
      id: input.organizationId,
      members: { some: { userId: input.userId, role: OWNER } },
      ...LIVE,
    },
    data: { name },
  });
  if (count === 0) throw new IsolationError();
  return { id: input.organizationId, name };
}

/** Throws `IsolationError` unless the user owns the organization. */
export async function assertOrganizationOwner(
  prisma: PrismaClient,
  input: { userId: string; organizationId: string },
): Promise<void> {
  const owner = await prisma.member.findFirst({
    where: { organizationId: input.organizationId, userId: input.userId, role: OWNER },
    select: { id: true },
  });
  if (!owner) throw new IsolationError();
}

/**
 * Claims every Space of an organization only its owner belongs to, unless it is the last one they
 * own, which hides it from the list. Each attempt claims under its own token, and the claimed
 * Spaces' `deletingAt` is its lease, which it renews while it runs. A later attempt takes the claim
 * over by replacing the token only once that lease has lapsed, so attempts never overlap and an
 * earlier one can no longer release the claim a later one is tearing down under.
 */
export async function claimOrganizationForDeletion(
  prisma: PrismaClient,
  input: { userId: string; organizationId: string },
): Promise<{ claimId: string; spaceIds: string[]; fresh: boolean }> {
  const claimId = `organization-deletion:${input.organizationId}:${randomUUID()}`;
  return withTransactionRetry(() =>
    prisma.$transaction(
      async (tx) => {
        await lockUserOrganizations(tx, input.userId);
        // Read a fresh snapshot after any pending join has committed.
        await lockOrganizationSpaces(tx, input.organizationId);
        const [owner, otherMembers, otherOwned] = await Promise.all([
          tx.member.findFirst({
            where: { organizationId: input.organizationId, userId: input.userId, role: OWNER },
            select: { id: true },
          }),
          // Guests only joined Spaces it shared; they lose those with it.
          tx.member.count({
            where: {
              organizationId: input.organizationId,
              userId: { not: input.userId },
              role: { not: GUEST_ROLE },
            },
          }),
          tx.member.count({
            where: {
              userId: input.userId,
              role: OWNER,
              organizationId: { not: input.organizationId },
              organization: LIVE,
            },
          }),
        ]);
        if (!owner) throw new IsolationError();
        if (otherMembers > 0) throw new SharedOrganizationError();
        if (otherOwned === 0) throw new CannotDeleteLastOrganizationError();
        // Any earlier claim counts, whichever operation placed it: an attempt that takes over
        // another's claim must never release it.
        const claimed: Prisma.SpaceWhereInput = {
          organizationId: input.organizationId,
          deletionClaimId: { not: null },
        };
        const live = await tx.space.count({
          where: {
            ...claimed,
            deletingAt: { gte: new Date(Date.now() - SPACE_DELETION_CLAIM_TIMEOUT_MS) },
          },
        });
        if (live > 0) throw new SpaceDeletionInProgressError();
        // Take over the lapsed claim, if any, under this attempt's token.
        const taken = await tx.space.updateMany({
          where: claimed,
          data: { deletingAt: new Date(), deletionClaimId: claimId, deletionAttemptId: null },
        });
        const spaces = await tx.space.findMany({
          where: { organizationId: input.organizationId },
          select: { id: true },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        });
        // Only the attempt that placed the claim may release it; every later attempt takes it
        // over instead.
        const fresh = taken.count === 0;
        for (const { id } of spaces) await claimSpaceForDeletion(tx, id, claimId);
        return { claimId, spaceIds: spaces.map((space) => space.id), fresh };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    ),
  );
}

/**
 * Undoes the caller's own claim before anything was torn down, so the organization is listed
 * again. A claim a later attempt took over no longer matches and stays in place.
 */
export async function releaseOrganizationDeletionClaim(
  prisma: PrismaClient,
  input: { organizationId: string; claimId: string },
): Promise<void> {
  await prisma.space.updateMany({
    where: { organizationId: input.organizationId, deletionClaimId: input.claimId },
    data: { deletingAt: null, deletionClaimId: null },
  });
}

/**
 * Sets an attempt's lease: now to renew it, or the epoch to hand it to the next attempt at once.
 * False once another attempt took the claim over or the Spaces are gone.
 */
export async function setOrganizationDeletionLease(
  prisma: PrismaClient,
  input: { organizationId: string; claimId: string; at: Date },
): Promise<boolean> {
  const { count } = await prisma.space.updateMany({
    where: { organizationId: input.organizationId, deletionClaimId: input.claimId },
    data: { deletingAt: input.at },
  });
  return count > 0;
}

/** Organizations whose deletion stopped part way and whose lease has lapsed, with their owner. */
export async function listStalledOrganizationDeletions(
  prisma: PrismaClient,
): Promise<{ id: string; ownerId: string }[]> {
  const spaces = await prisma.space.findMany({
    where: {
      deletionClaimId: { startsWith: "organization-deletion:" },
      deletingAt: { lt: new Date(Date.now() - SPACE_DELETION_CLAIM_TIMEOUT_MS) },
      organization: { members: { some: { role: OWNER } } },
    },
    distinct: ["organizationId"],
    select: {
      organizationId: true,
      organization: {
        select: { members: { where: { role: OWNER }, select: { userId: true }, take: 1 } },
      },
    },
  });
  return spaces.map((space) => ({
    id: space.organizationId,
    ownerId: space.organization.members[0]!.userId,
  }));
}

/** Deletes the organization once its Spaces are gone; the rest of its rows go by cascade. */
export async function deleteEmptyOrganization(
  prisma: Pick<Prisma.TransactionClient, "organization">,
  organizationId: string,
): Promise<void> {
  const { count } = await prisma.organization.deleteMany({
    where: { id: organizationId, spaces: { none: {} } },
  });
  // A Space created after the claim; deleting again claims and tears it down.
  if (count === 0 && (await prisma.organization.findUnique({ where: { id: organizationId } })))
    throw new SpaceDeletionInProgressError();
}

/** The default Space of the user's oldest organization. */
export async function firstOrganizationSpace(prisma: PrismaClient, userId: string) {
  const space = await prisma.space.findFirst({
    where: {
      isDefault: true,
      deletingAt: null,
      organization: { members: { some: { userId, role: OWNER } } },
    },
    orderBy: [{ organization: { createdAt: "asc" } }, { organizationId: "asc" }],
    select: { id: true },
  });
  if (!space) throw new IsolationError();
  return space.id;
}
