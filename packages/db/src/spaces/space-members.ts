import { randomUUID } from "node:crypto";
import type { JobPublisher } from "@rakazo/adapter-kit";
import { TRANSFERRED_WATCH_ROUTE } from "@rakazo/contracts";
import { ClientError, displayName } from "@rakazo/core";
import { GUEST_ROLE, isOwnerRole } from "../billing/billing.js";
import type { RetiredMemberComputer } from "../computers/computers.js";
import {
  computerScopeKey,
  retireMemberComputers,
  userControlHeldBy,
} from "../computers/computers.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";
import { transaction } from "../database/transaction-retry.js";
import { cancelRunsInTransaction } from "../runs/cancel-runs.js";
import { appendEventInTransaction } from "../threads/events.js";
import { activeRunStatuses } from "../threads/thread-listing.js";
import { createPendingSteeringRun } from "../threads/thread-steering.js";
import type { RunTeardownTarget } from "./groups.js";
import { snapshotRunTeardownTargets } from "./groups.js";
import { OrganizationAdminRequiredError, organizationRole } from "./organization-members.js";
import {
  lockSpaceDeletion,
  MAX_SPACES_PER_MEMBER,
  personalOrganizationIds,
  rehomeSharedItems,
  SpaceLimitError,
  SpaceNotFoundError,
} from "./spaces.js";

/** Owner-only actions. */
export class SpaceOwnerRequiredError extends ClientError {
  constructor() {
    super("FORBIDDEN", "Only the space owner can do that");
    this.name = "SpaceOwnerRequiredError";
  }
}

export class SpaceMemberNotFoundError extends ClientError {
  constructor() {
    super("NOT_FOUND", "Member not found");
    this.name = "SpaceMemberNotFoundError";
  }
}

export class CannotRemoveSpaceOwnerError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "The space owner cannot be removed");
    this.name = "CannotRemoveSpaceOwnerError";
  }
}

export class SpaceOwnerCannotLeaveError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "The space owner cannot leave; delete the space instead");
    this.name = "SpaceOwnerCannotLeaveError";
  }
}

export type SpaceRef = { spaceId: string; userId: string };

/** A departure records the backup jobs for the departing member's own computers as it commits. */
type DepartureDeps = { prisma: PrismaClient; jobs: Pick<JobPublisher, "enqueueManyIn"> };

/**
 * What a departure stopped. The caller cancels the runs' jobs, tears down their
 * screens, then expires their leases, as after archiving a group.
 */
export type SpaceDeparture = {
  cancelledRunIds: string[];
  /** Runs queued for other members' follow-ups that waited behind a cancelled run. */
  continuationRunIds: string[];
  computers: RunTeardownTarget[];
  /** Screens they held, their leases already ended, for the usual expiry to release. */
  heldControls: Array<{ computerId: string; leaseId: string }>;
  /** Newest run.cancelled seq per thread, for realtime fanout. */
  events: Array<{ threadId: string; seq: number }>;
  /** Their own computers with private bots, retired, to delete now; each has a backup job. */
  memberComputers: RetiredMemberComputer[];
};

/** Whether other people belong to the Space, so they share its chats, computers and browser. */
export async function spaceIsShared(
  db: Pick<PrismaClient, "spaceMember">,
  spaceId: string,
): Promise<boolean> {
  return (await db.spaceMember.count({ where: { spaceId }, take: 2 })) > 1;
}

type SpaceMemberCheckOptions = {
  /** Require the member's user account not to be deactivated. */
  activeAccount?: boolean;
  /** Require the Space not to be paused. */
  notPaused?: boolean;
  /** Include Spaces already marked for deletion (`deletingAt != null`). Defaults to false. */
  includeDeleting?: boolean;
};

function spaceMemberWhere(
  ref: SpaceRef,
  options?: SpaceMemberCheckOptions,
): Prisma.SpaceMemberWhereUniqueInput {
  const space: Prisma.SpaceWhereInput = {
    ...(options?.includeDeleting ? {} : { deletingAt: null }),
    ...(options?.notPaused ? { pausedAt: null } : {}),
  };
  return {
    spaceId_userId: { spaceId: ref.spaceId, userId: ref.userId },
    ...(Object.keys(space).length > 0 ? { space } : {}),
    ...(options?.activeAccount ? { member: { user: { deactivatedAt: null } } } : {}),
  };
}

export async function isSpaceMember(
  db: Pick<PrismaClient, "spaceMember">,
  ref: SpaceRef,
  options?: SpaceMemberCheckOptions,
): Promise<boolean> {
  const membership = await db.spaceMember.findUnique({
    where: spaceMemberWhere(ref, options),
    select: { id: true },
  });
  return membership !== null;
}

export async function requireSpaceMember(
  db: Pick<PrismaClient, "spaceMember">,
  ref: SpaceRef,
  options?: SpaceMemberCheckOptions,
): Promise<void> {
  if (!(await isSpaceMember(db, ref, options))) {
    throw new ClientError("FORBIDDEN", "Not a member of this Space");
  }
}

export async function spaceMemberRole(
  db: Pick<PrismaClient, "spaceMember">,
  ref: SpaceRef,
  options?: SpaceMemberCheckOptions,
): Promise<string | null> {
  const membership = await db.spaceMember.findUnique({
    where: spaceMemberWhere(ref, options),
    select: { role: true },
  });
  return membership?.role ?? null;
}

/**
 * Whether a background job's person is still in the Space (not being deleted) and its bot is
 * still unarchived there. Pass `ownBot: true` when the bot must still belong to that user.
 */
export async function ownerStillActive(
  db: Pick<PrismaClient, "spaceMember" | "bot">,
  ref: SpaceRef & { botId: string },
  options?: { ownBot?: boolean },
): Promise<boolean> {
  const [member, bot] = await Promise.all([
    isSpaceMember(db, ref),
    db.bot.findFirst({
      where: {
        id: ref.botId,
        spaceId: ref.spaceId,
        ...(options?.ownBot ? { userId: ref.userId } : {}),
        archivedAt: null,
      },
      select: { id: true },
    }),
  ]);
  return member && bot !== null;
}

export async function requireSpaceOwner(
  db: Pick<PrismaClient, "spaceMember">,
  input: SpaceRef,
): Promise<void> {
  if (!(await isSpaceOwner(db, input))) throw new SpaceOwnerRequiredError();
}

export async function isSpaceOwner(
  db: Pick<PrismaClient, "spaceMember">,
  ref: SpaceRef,
  options?: Pick<SpaceMemberCheckOptions, "activeAccount">,
): Promise<boolean> {
  const role = await spaceMemberRole(db, ref, { includeDeleting: true, ...options });
  return Boolean(role && isOwnerRole(role));
}

export async function listSpaceMembers(
  prisma: PrismaClient,
  input: SpaceRef,
): Promise<{
  spaceName: string;
  members: Array<{
    userId: string;
    name: string;
    email: string;
    image: string | null;
    role: "owner" | "member";
    guest: boolean;
  }>;
  canManage: boolean;
  openInvites: number;
  addable?: Array<{ userId: string; name: string; email: string; image: string | null }>;
  organizationName?: string;
  enrollOrganizationMembers?: boolean;
}> {
  const rows = await prisma.spaceMember.findMany({
    where: { spaceId: input.spaceId },
    select: {
      userId: true,
      role: true,
      space: {
        select: {
          name: true,
          organizationId: true,
          isDefault: true,
          enrollOrganizationMembers: true,
          organization: { select: { name: true } },
        },
      },
      member: {
        select: { role: true, user: { select: { name: true, email: true, image: true } } },
      },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const self = rows.find((row) => row.userId === input.userId);
  if (!self) throw new SpaceNotFoundError();
  const members = rows
    .map((row) => ({
      userId: row.userId,
      name: row.member.user.name,
      email: row.member.user.email,
      image: row.member.user.image,
      role: isOwnerRole(row.role) ? ("owner" as const) : ("member" as const),
      guest: row.member.role === GUEST_ROLE,
    }))
    .sort((a, b) => Number(b.role === "owner") - Number(a.role === "owner"));
  const canManage = isOwnerRole(self.role);
  if (!canManage) return { spaceName: self.space.name, members, canManage, openInvites: 0 };
  // Only a full member of the organization sees who else is in it: an owner whose removal is
  // still finishing is a guest already.
  const inOrganization = self.member.role !== GUEST_ROLE;
  const [openInvites, others] = await Promise.all([
    prisma.spaceInvite.count({
      where: { spaceId: input.spaceId, acceptedAt: null, expiresAt: { gt: new Date() } },
    }),
    inOrganization
      ? addableOrganizationMembers(prisma, self.space.organizationId, input.spaceId)
      : [],
  ]);
  return {
    spaceName: self.space.name,
    members,
    canManage,
    openInvites,
    addable: others,
    organizationName: self.space.organization.name,
    enrollOrganizationMembers:
      !self.space.isDefault &&
      inOrganization &&
      (self.space.enrollOrganizationMembers || organizationRole(self.member.role) !== "member")
        ? self.space.enrollOrganizationMembers
        : undefined,
  };
}

export async function addableOrganizationMembers(
  prisma: Pick<PrismaClient, "member">,
  organizationId: string,
  spaceId: string,
) {
  const others = await prisma.member.findMany({
    where: {
      organizationId,
      role: { not: GUEST_ROLE },
      spaceMemberships: { none: { spaceId } },
    },
    select: {
      userId: true,
      _count: { select: { spaceMemberships: true } },
      user: { select: { name: true, email: true, image: true } },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return others
    .filter((row) => row._count.spaceMemberships < MAX_SPACES_PER_MEMBER)
    .map(({ userId, user }) => ({ userId, ...user }));
}

/**
 * Whether the actor would see anyone in `addableOrganizationMembers`, without reading them all.
 * A guest never does.
 */
export async function hasAddableOrganizationMember(
  prisma: Pick<PrismaClient, "$queryRaw">,
  organizationId: string,
  actor: { spaceId: string; userId: string },
) {
  const found = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT m.id FROM member m
    WHERE m."organizationId" = ${organizationId} AND m.role <> ${GUEST_ROLE}
      AND NOT EXISTS (
        SELECT 1 FROM space_members s
        WHERE s."spaceId" = ${actor.spaceId} AND s."userId" = m."userId"
      )
      AND EXISTS (
        SELECT 1 FROM member viewer
        WHERE viewer."organizationId" = m."organizationId"
          AND viewer."userId" = ${actor.userId} AND viewer.role <> ${GUEST_ROLE}
      )
      AND (
        SELECT COUNT(*) FROM space_members s
        WHERE s."organizationId" = m."organizationId" AND s."userId" = m."userId"
      ) < ${MAX_SPACES_PER_MEMBER}
    LIMIT 1`;
  return found.length > 0;
}

/**
 * Owner only: adds someone who is already a full member of the Space's organization, so nobody
 * outside it joins without an invite link. False when they already belonged to it.
 */
export async function addSpaceMember(
  prisma: PrismaClient,
  input: SpaceRef & { memberUserId: string },
): Promise<boolean> {
  return prisma.$transaction((tx) => addSpaceMemberInTransaction(tx, input));
}

export async function addSpaceMemberInTransaction(
  tx: Prisma.TransactionClient,
  input: SpaceRef & { memberUserId: string; requireOrganizationAdmin?: boolean },
): Promise<boolean> {
  // Under the lock a deletion and a handover take, so the owner and the Space are current.
  await lockSpaceDeletion(tx, input.spaceId);
  await requireSpaceOwner(tx, input);
  const space = await tx.space.findUnique({
    where: { id: input.spaceId },
    select: { organizationId: true, deletingAt: true },
  });
  if (!space || space.deletingAt) throw new SpaceNotFoundError();
  // Locked, so a removal from the organization either finishes first or waits for this. Both
  // people must still be full members: an owner whose removal is finishing adds nobody.
  const rows = await tx.$queryRaw<Array<{ userId: string; role: string }>>`
      SELECT "userId", role FROM "member"
      WHERE "organizationId" = ${space.organizationId}
        AND "userId" IN (${input.memberUserId}, ${input.userId})
      ORDER BY "userId"
      FOR UPDATE
    `;
  const full = (userId: string) =>
    rows.some((row) => row.userId === userId && row.role !== GUEST_ROLE);
  if (!full(input.userId)) throw new SpaceOwnerRequiredError();
  if (
    input.requireOrganizationAdmin &&
    organizationRole(rows.find((row) => row.userId === input.userId)?.role ?? "") === "member"
  )
    throw new OrganizationAdminRequiredError();
  if (!full(input.memberUserId)) throw new SpaceMemberNotFoundError();
  const already = await tx.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: input.spaceId, userId: input.memberUserId } },
    select: { id: true },
  });
  if (already) return false;
  const count = await tx.spaceMember.count({
    where: { organizationId: space.organizationId, userId: input.memberUserId },
  });
  if (count >= MAX_SPACES_PER_MEMBER) throw new SpaceLimitError();
  await tx.spaceMember.upsert({
    where: { spaceId_userId: { spaceId: input.spaceId, userId: input.memberUserId } },
    create: {
      id: randomUUID(),
      spaceId: input.spaceId,
      organizationId: space.organizationId,
      userId: input.memberUserId,
      role: "member",
      createdAt: new Date(),
    },
    update: {},
  });
  return true;
}

/** Owner only. The removed person's bots, chats and routines stay with the space. */
export async function removeSpaceMember(
  deps: DepartureDeps,
  input: SpaceRef & { memberUserId: string },
): Promise<SpaceDeparture> {
  const { prisma } = deps;
  await requireSpaceOwner(prisma, input);
  const target = await prisma.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: input.spaceId, userId: input.memberUserId } },
    select: { role: true },
  });
  if (!target) throw new SpaceMemberNotFoundError();
  if (input.memberUserId === input.userId || isOwnerRole(target.role)) {
    throw new CannotRemoveSpaceOwnerError();
  }
  return departSpace(deps, {
    spaceId: input.spaceId,
    userId: input.memberUserId,
    removedBy: input.userId,
  });
}

/** Members only; an owner deletes the space instead. */
export async function leaveSpace(deps: DepartureDeps, input: SpaceRef): Promise<SpaceDeparture> {
  const { prisma } = deps;
  const membership = await prisma.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: input.spaceId, userId: input.userId } },
    select: { role: true },
  });
  if (!membership) throw new SpaceNotFoundError();
  if (isOwnerRole(membership.role)) throw new SpaceOwnerCannotLeaveError();
  return departSpace(deps, { ...input, leaving: true });
}

/** A deactivated account was turned back on while it was leaving its invited Spaces. */
class AccountReactivatedError extends Error {}

/**
 * Before deleting or after deactivating an account: leave every Space it was invited into, so what
 * it made there passes to each Space's owner. Spaces in its own organizations are left alone: they
 * go with a deleted account and stay with a deactivated one. A deleted account also hands the
 * Spaces it owns elsewhere to a teammate; a `deactivated` one keeps them, since it may come back,
 * and stops leaving once it is active again.
 */
export async function leaveInvitedSpaces(
  deps: DepartureDeps,
  userId: string,
  /** Runs after each departure commits, so a later failure loses no earlier follow-up. */
  onDeparture: (departure: SpaceDeparture & { spaceId: string }) => Promise<void>,
  { deactivated = false }: { deactivated?: boolean } = {},
): Promise<Array<SpaceDeparture & { spaceId: string }>> {
  const { prisma } = deps;
  const memberships = await prisma.spaceMember.findMany({
    where: { userId, organizationId: { notIn: await personalOrganizationIds(prisma, userId) } },
    select: { spaceId: true, role: true },
  });
  const departures: Array<SpaceDeparture & { spaceId: string }> = [];
  for (const membership of memberships) {
    const { spaceId } = membership;
    if (deactivated && isOwnerRole(membership.role)) continue;
    // Someone who left or was removed meanwhile has already departed: nothing is left to do. A
    // deactivated account made owner meanwhile keeps the Space. A deleted owner that cannot hand
    // it over stays, so its things there go with the account.
    const departure = await departSpace(deps, {
      spaceId,
      userId,
      ...(deactivated ? { leaving: true, deactivated } : { handOver: true }),
    }).catch((error: unknown) => {
      if (error instanceof SpaceMemberNotFoundError) return null;
      if (error instanceof SpaceOwnerCannotLeaveError) return null;
      if (error instanceof AccountReactivatedError) return "reactivated" as const;
      throw error;
    });
    if (departure === "reactivated") break;
    if (!departure) continue;
    departures.push({ spaceId, ...departure });
    await onDeparture({ spaceId, ...departure });
  }
  return departures;
}

type DeparturePeer = { id: string; userId: string; role: string; member: { role: string } };

function handoverSuccessor(others: DeparturePeer[], fallbackOwnerId?: string) {
  const coOwner = others.some(
    (peer) => isOwnerRole(peer.role) && (!fallbackOwnerId || peer.member.role !== GUEST_ROLE),
  );
  return coOwner ? undefined : others.find((peer) => peer.member.role !== GUEST_ROLE);
}

/** Spaces where an account deletion's departure transfers its shared computers to someone else. */
export async function accountDepartureTransferSpaces(prisma: PrismaClient, userId: string) {
  const memberships = await prisma.spaceMember.findMany({
    where: { userId, organizationId: { notIn: await personalOrganizationIds(prisma, userId) } },
    select: {
      spaceId: true,
      role: true,
      space: {
        select: {
          memberships: {
            where: { userId: { not: userId } },
            select: { id: true, userId: true, role: true, member: { select: { role: true } } },
          },
        },
      },
    },
  });
  return memberships
    .filter(({ role, space: { memberships: others } }) =>
      isOwnerRole(role)
        ? Boolean(handoverSuccessor(others))
        : others.some((peer) => isOwnerRole(peer.role)),
    )
    .map(({ spaceId }) => spaceId);
}

/**
 * Makes the longest-standing full member the departing owner's Space's owner, so the account can
 * leave it like anyone else, and returns who. Null when another owner already keeps it, or when
 * only guests are left and the Space goes with the account (claimSpacesLeavingWithAccount): either
 * way the account's own things in it go with the account.
 */
async function handOwnership(
  tx: Prisma.TransactionClient,
  input: SpaceRef & { organizationId: string; fallbackOwnerId?: string },
  others: DeparturePeer[],
): Promise<string | null> {
  const { spaceId, userId, fallbackOwnerId } = input;
  const successor = handoverSuccessor(others, fallbackOwnerId);
  if (successor) {
    await tx.spaceMember.update({ where: { id: successor.id }, data: { role: "owner" } });
    return successor.userId;
  }
  if (!fallbackOwnerId) return null;
  // Only while they still manage the organization. Their row is locked, so a role change either
  // waits for this handover or is seen by it.
  const [remover] = await tx.$queryRaw<Array<{ role: string }>>`
    SELECT role FROM "member"
    WHERE "organizationId" = ${input.organizationId} AND "userId" = ${fallbackOwnerId}
    FOR SHARE
  `;
  if (!remover || organizationRole(remover.role) === "member")
    throw new OrganizationAdminRequiredError();
  // Nobody else full belongs to it: whoever removed its owner from the organization keeps it,
  // named after them so it stands apart from the new owner's own Spaces.
  const departing = await tx.user.findUnique({ where: { id: userId }, select: { name: true } });
  const name = departing ? displayName(departing.name, "").slice(0, 60).trim() : "";
  if (name) await tx.space.update({ where: { id: spaceId }, data: { name } });
  await tx.spaceMember.upsert({
    where: { spaceId_userId: { spaceId, userId: fallbackOwnerId } },
    create: {
      id: randomUUID(),
      spaceId,
      organizationId: input.organizationId,
      userId: fallbackOwnerId,
      role: "owner",
      createdAt: new Date(),
    },
    update: { role: "owner" },
  });
  return fallbackOwnerId;
}

/**
 * Takes someone being removed from an organization out of each of its Spaces, as a removal from
 * each Space would. A Space they own passes to its longest-standing full member, else to
 * `removedBy` while they still manage the organization, so their work stays with it. Each
 * departure's follow-up runs once it commits, so a later failure loses no earlier one.
 */
export async function leaveOrganizationSpaces(
  deps: DepartureDeps,
  input: { organizationId: string; userId: string; removedBy: string },
  onDeparture: (departure: SpaceDeparture & { spaceId: string }) => Promise<void>,
): Promise<Array<SpaceDeparture & { spaceId: string }>> {
  const { prisma } = deps;
  const memberships = await prisma.spaceMember.findMany({
    where: { organizationId: input.organizationId, userId: input.userId },
    select: { spaceId: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const departures: Array<SpaceDeparture & { spaceId: string }> = [];
  for (const { spaceId } of memberships) {
    const departure = await departSpace(deps, {
      spaceId,
      userId: input.userId,
      handOver: true,
      fallbackOwnerId: input.removedBy,
    }).catch((error: unknown) => {
      // Already gone from it, by leaving or another removal.
      if (error instanceof SpaceMemberNotFoundError) return null;
      throw error;
    });
    if (!departure) continue;
    departures.push({ spaceId, ...departure });
    await onDeparture({ spaceId, ...departure });
  }
  return departures;
}

/**
 * Take one person out of a Space. What they made there for everyone (bots,
 * chats, routines, sections) passes to the Space's owner, so nothing keeps
 * running with the credentials of someone who left. What was theirs alone
 * (credentials, connections, MCP servers, approval rules, preferences) is
 * deleted. Their organization membership goes too once no Space there is left.
 * Their unfinished runs there are cancelled: those run with their accounts.
 */
async function departSpace(
  { prisma, jobs }: DepartureDeps,
  input: SpaceRef & {
    removedBy?: string;
    leaving?: boolean;
    deactivated?: boolean;
    /** A departing owner first hands the Space over, in the same transaction, so a failed
     * departure never leaves it handed over without having left. */
    handOver?: boolean;
    /** Who takes it over when no other full member can; a co-owner keeps it as it is. */
    fallbackOwnerId?: string;
  },
): Promise<SpaceDeparture> {
  const { spaceId, userId, removedBy, leaving, deactivated, handOver, fallbackOwnerId } = input;
  // Bots, routines and credentials are tenant rows; this moves them between people.
  return runAsSystem("move a departing member's Space content to its owner", () =>
    transaction(
      prisma,
      async (tx) => {
        await lockSpaceDeletion(tx, spaceId);
        if (deactivated) {
          // Held until commit, so a reactivation lands either before this (and it stays) or
          // after it (and the departure stands).
          const [account] = await tx.$queryRaw<Array<{ deactivatedAt: Date | null }>>`
              SELECT "deactivatedAt" FROM "user" WHERE id = ${userId} FOR SHARE
            `;
          if (!account?.deactivatedAt) throw new AccountReactivatedError();
        }
        const departing = await tx.spaceMember.findUnique({
          where: { spaceId_userId: { spaceId, userId } },
          select: {
            id: true,
            organizationId: true,
            role: true,
          },
        });
        if (!departing) throw new SpaceMemberNotFoundError();
        if (fallbackOwnerId) {
          // Serialize the handover with a guest upgrade, even when other Spaces remain
          // and cleanup would never write the organization membership.
          const [guest] = await tx.$queryRaw<Array<{ id: string }>>`
              SELECT id FROM "member" WHERE "organizationId" = ${departing.organizationId}
                AND "userId" = ${userId} AND role = ${GUEST_ROLE} FOR UPDATE
            `;
          if (!guest) throw new SpaceMemberNotFoundError();
        }
        const others = await tx.spaceMember.findMany({
          where: { spaceId, userId: { not: userId } },
          select: { id: true, userId: true, role: true, member: { select: { role: true } } },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        });
        // A removal checks the remover again under the lock: ownership may have moved since.
        if (removedBy !== undefined) {
          const remover = others.find((member) => member.userId === removedBy);
          if (!remover || !isOwnerRole(remover.role)) throw new SpaceOwnerRequiredError();
          if (isOwnerRole(departing.role)) throw new CannotRemoveSpaceOwnerError();
        }
        // Someone made owner since they asked to leave stays: the Space is theirs now.
        if (leaving && isOwnerRole(departing.role)) throw new SpaceOwnerCannotLeaveError();
        let ownerId = others.find((member) => isOwnerRole(member.role))?.userId;
        // Removing someone from the organization hands their Space only to someone staying in
        // it: a co-owner whose own removal is still finishing is a guest already.
        const stayingOwner = others.find(
          (member) => isOwnerRole(member.role) && member.member.role !== GUEST_ROLE,
        )?.userId;
        if (fallbackOwnerId && stayingOwner) ownerId = stayingOwner;
        else if (handOver && isOwnerRole(departing.role)) {
          ownerId =
            (await handOwnership(
              tx,
              { spaceId, userId, organizationId: departing.organizationId, fallbackOwnerId },
              others,
            )) ?? undefined;
          if (!ownerId) throw new SpaceOwnerCannotLeaveError();
        }
        if (!ownerId) throw new CannotRemoveSpaceOwnerError();

        const runs = await tx.run.findMany({
          where: { spaceId, userId, status: { in: activeRunStatuses } },
          select: {
            id: true,
            taskId: true,
            threadId: true,
            botId: true,
            userId: true,
            spaceId: true,
          },
        });
        const cancelledRunIds = runs.map((run) => run.id);
        // Snapshot before cancelling: an expired lease still names the run's screen.
        const { targets } = await snapshotRunTeardownTargets(tx, cancelledRunIds);
        const cancelled = await cancelRunsInTransaction(tx, runs, new Date());
        const latestSeq = new Map<string, number>();
        if (cancelled.length) {
          await tx.event.deleteMany({
            where: { type: "thread.progress", runId: { in: cancelledRunIds } },
          });
          for (const run of cancelled) {
            const event = await appendEventInTransaction(tx, {
              spaceId,
              threadId: run.threadId,
              botId: run.botId,
              runId: run.id,
              type: "run.cancelled",
              payload: {},
            });
            latestSeq.set(run.threadId, event.seq);
          }
        }
        // Queued follow-ups would otherwise start a run as them.
        await tx.steeringMessage.deleteMany({ where: { userId, bot: { spaceId } } });
        // Others' follow-ups that waited behind a cancelled run start now, as they would
        // once it finished.
        const continuationRunIds: string[] = [];
        const waiting = new Map(
          cancelled.map(({ threadId, botId }) => [`${threadId}:${botId}`, { threadId, botId }]),
        );
        for (const thread of waiting.values()) {
          const id = await createPendingSteeringRun(tx, { spaceId, ...thread });
          if (id) continuationRunIds.push(id);
        }

        await moveSections(tx, { spaceId, fromUserId: userId, toUserId: ownerId });
        const reassign = { where: { spaceId, userId }, data: { userId: ownerId } };
        await tx.bot.updateMany(reassign);
        // Their private chats stay theirs, unread by anyone, and are never handed over.
        await tx.thread.updateMany({
          ...reassign,
          where: { ...reassign.where, memberUserId: null },
        });
        await tx.chatGroup.updateMany(reassign);
        // A screen they hold is no one's to release now: end the lease so others can take it.
        // Found before their computers change hands, so a lease from before holders were
        // recorded (held by whoever the computer is kept for) is theirs, not the owner's.
        const held = await tx.computer.findMany({
          where: {
            spaceId,
            controlHolder: "user",
            ...userControlHeldBy(userId),
          },
          select: { id: true, controlLeaseId: true },
        });
        if (held.length) {
          await tx.computer.updateMany({
            where: { id: { in: held.map((computer) => computer.id) } },
            data: { controlLeaseExpiresAt: new Date(), controlUserId: userId },
          });
        }
        // Their own computers for private bots are never handed over: they are deleted right
        // after this commits, and the backup jobs recorded with it delete them if that fails.
        const memberComputers = await retireMemberComputers(tx, jobs, { spaceId, userId });
        // Their computers go with the bots, so the computer limit counts them for the owner.
        await tx.computer.updateMany({
          ...reassign,
          where: { ...reassign.where, scope: { not: "member" } },
        });
        // A team computer is found by its person. A departing owner's is the Space's one Team
        // Computer, so it is found by the next owner's key from now on; any other is retired
        // so someone who rejoins starts fresh. The home key, and with it the files, stays.
        // Dedicated computers are found by their bot, so their key stays as it is.
        const teamComputer = await tx.computer.findUnique({
          where: { scopeKey: computerScopeKey({ mode: "team", spaceId, userId }) },
          select: { id: true },
        });
        if (teamComputer) {
          const ownerKey = computerScopeKey({ mode: "team", spaceId, userId: ownerId });
          const keepsSpaceComputer =
            isOwnerRole(departing.role) &&
            !(await tx.computer.findUnique({
              where: { scopeKey: ownerKey },
              select: { id: true },
            }));
          await tx.computer.update({
            where: { id: teamComputer.id },
            data: { scopeKey: keepsSpaceComputer ? ownerKey : `transferred:${teamComputer.id}` },
          });
        }
        // Routines from their private chats stop, stay theirs and are never handed over.
        await tx.routine.updateMany({
          where: { spaceId, memberUserId: userId },
          data: { active: false, nextRunAt: null, resumeOnRestore: false },
        });
        // Paused: the owner's accounts must not start running someone else's prompt unasked.
        // Drop the departed member's routing pins along with their last reading and backoff.
        await tx.$executeRaw`
            UPDATE routines
            SET "userId" = ${ownerId}, active = false, "nextRunAt" = NULL,
                watch = CASE WHEN watch->>'kind' = 'tool'
                  THEN (watch - 'installId' - 'installName') || jsonb_build_object('routeKey', ${TRANSFERRED_WATCH_ROUTE}::text)
                  ELSE watch END,
                "watchState" = NULL, "accountFailures" = 0, "resumeOnRestore" = false, "updatedAt" = now()
            WHERE "spaceId" = ${spaceId} AND "userId" = ${userId} AND "memberUserId" IS NULL
          `;

        const own = { spaceId, userId };
        await tx.botSecret.deleteMany({ where: own });
        // Their vault for this Space only; the account vault every Space uses stays theirs.
        await tx.vaultCredential.deleteMany({ where: own });
        await tx.botMcpServer.deleteMany({
          where: { spaceId, OR: [{ userId }, { server: { userId } }] },
        });
        // What they made available in other Spaces of theirs keeps working there; the rest
        // of their tools here, plugins with all their parts, goes.
        await rehomeSharedItems(tx, { spaceId, userId });
        await tx.capabilityInstall.deleteMany({ where: own });
        await tx.mcpServer.deleteMany({ where: own });
        await tx.agentSkill.deleteMany({ where: own });
        await tx.mcpServerSpace.deleteMany({ where: own });
        await tx.capabilityInstallSpace.deleteMany({ where: own });
        await tx.agentSkillSpace.deleteMany({ where: own });
        // The bots they chose here for their account vault's items. An item they limited here
        // stays limited, so rejoining never opens it to every bot.
        await tx.vaultCredentialBot.deleteMany({ where: own });
        await tx.mcpOAuthSession.deleteMany({ where: own });
        await tx.modelOAuthSession.deleteMany({ where: own });
        await tx.connection.deleteMany({ where: own });
        await tx.messagingIdentity.deleteMany({ where: own });
        await tx.messagingLinkCode.deleteMany({ where: own });
        await tx.messagingInstallation.deleteMany({ where: own });
        await tx.messagingInstallSession.deleteMany({ where: own });
        await tx.actionApprovalRule.deleteMany({ where: { spaceId, createdByUserId: userId } });
        await tx.actionAutoReviewPreference.deleteMany({ where: own });
        await tx.notificationPreference.deleteMany({ where: own });
        await tx.secret.deleteMany({ where: own });
        // Links they made stop working, so nobody, them included, joins on their word now.
        await tx.spaceInvite.deleteMany({
          where: { spaceId, createdByUserId: userId, acceptedAt: null },
        });
        // Model, voice and role preferences, setting overrides, AI consents and their read state
        // in each chat cascade from here.
        await tx.spaceMember.delete({ where: { id: departing.id } });
        // A guest belonged only through its Spaces; a full member keeps their organization.
        await tx.member.deleteMany({
          where: {
            organizationId: departing.organizationId,
            userId,
            role: GUEST_ROLE,
            spaceMemberships: { none: {} },
          },
        });
        return {
          cancelledRunIds,
          continuationRunIds,
          computers: targets,
          heldControls: held.flatMap((computer) =>
            computer.controlLeaseId
              ? [{ computerId: computer.id, leaseId: computer.controlLeaseId }]
              : [],
          ),
          events: [...latestSeq].map(([threadId, seq]) => ({ threadId, seq })),
          memberComputers,
        };
      },
      { serializable: true },
    ),
  );
}

/** Sections are unique per (space, person, name): merge into the owner's same-named one. */
async function moveSections(
  tx: Prisma.TransactionClient,
  input: { spaceId: string; fromUserId: string; toUserId: string },
): Promise<void> {
  const [moving, kept] = await Promise.all([
    tx.botSection.findMany({
      where: { spaceId: input.spaceId, userId: input.fromUserId },
      select: { id: true, name: true },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }],
    }),
    tx.botSection.findMany({
      where: { spaceId: input.spaceId, userId: input.toUserId },
      select: { id: true, name: true, position: true },
    }),
  ]);
  const keptByName = new Map(kept.map((section) => [section.name, section.id]));
  let position = Math.max(-1, ...kept.map((section) => section.position));
  for (const section of moving) {
    const target = keptByName.get(section.name);
    if (target) {
      await tx.bot.updateMany({ where: { sectionId: section.id }, data: { sectionId: target } });
      await tx.chatGroup.updateMany({
        where: { sectionId: section.id },
        data: { sectionId: target },
      });
      await tx.botSection.delete({ where: { id: section.id } });
    } else {
      position += 1;
      await tx.botSection.update({
        where: { id: section.id },
        data: { userId: input.toUserId, position },
      });
    }
  }
}
