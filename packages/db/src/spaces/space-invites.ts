import { createHash, randomBytes, randomUUID } from "node:crypto";
import { ClientError } from "@rakazo/core";
import { GUEST_ROLE } from "../billing/billing.js";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { withTransactionRetry } from "../database/transaction-retry.js";
import {
  enforceSpaceInvitePolicy,
  invitationEmailAllowance,
  lockJoinChecks,
  lockOrganizationMembers,
  normalizeEmail,
  recordInvitationEmail,
  requireInvitableAddress,
} from "./organization-members.js";
import type { SpaceRef } from "./space-members.js";
import {
  PointAskSharingError,
  requireSpaceOwner,
  SpaceOwnerRequiredError,
} from "./space-members.js";
import {
  lockSpaceDeletion,
  MAX_SPACES_PER_MEMBER,
  SpaceLimitError,
  SpaceNotFoundError,
  SpacePausedError,
} from "./spaces.js";

const SPACE_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Open links per Space, so a lost or leaked batch stays small. */
export const MAX_OPEN_SPACE_INVITES = 20;

export class SpaceInviteLimitError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "Too many open invite links; wait for some to be used or expire");
    this.name = "SpaceInviteLimitError";
  }
}

/** One answer for unknown, expired, and used links, so none can be told apart. */
export class SpaceInviteNotFoundError extends ClientError {
  constructor() {
    super("NOT_FOUND", "This invite link is invalid or has expired");
    this.name = "SpaceInviteNotFoundError";
  }
}

function hashInviteToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * A new single-use link. Only its SHA-256 is stored; the token is returned once. With an address,
 * the link is also for emailing there, under the daily limits organization invitations count
 * with: `email` comes back only when it may go out now, and otherwise the owner shares the link
 * by hand. Whoever opens it from outside the organization joins as a guest in this Space alone.
 */
export async function createSpaceInvite(
  prisma: PrismaClient,
  input: SpaceRef & {
    email?: {
      address: string;
      sendsEmail: boolean;
      /** Names the address in the security log: a hash keyed with a server secret. */
      recipientKey: (email: string) => string;
    };
  },
): Promise<{
  token: string;
  expiresAt: Date;
  email?: { to: string; spaceName: string; inviterName: string };
}> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SPACE_INVITE_TTL_MS);
  const to = input.email && normalizeEmail(input.email.address);
  const mail =
    input.email && to ? { ...input.email, to, recipient: input.email.recipientKey(to) } : null;
  const email = await prisma.$transaction(async (tx) => {
    // Serializes concurrent links for one Space, so the cap holds, and checks the owner under
    // the same lock a handover takes.
    await lockSpaceDeletion(tx, input.spaceId);
    await requireSpaceOwner(tx, input);
    // An owner being removed from the organization is a guest already, and invites nobody.
    const owner = await tx.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId: input.spaceId, userId: input.userId } },
      select: { member: { select: { role: true } } },
    });
    if (owner?.member.role === GUEST_ROLE) throw new SpaceOwnerRequiredError();
    // A Space being deleted would refuse the link the moment it is opened.
    const space = await tx.space.findUnique({
      where: { id: input.spaceId },
      select: { deletingAt: true, name: true, organizationId: true, sharedPointAskGrant: true },
    });
    if (!space || space.deletingAt) throw new SpaceNotFoundError();
    if (space.sharedPointAskGrant) throw new PointAskSharingError();
    const open = await tx.spaceInvite.count({
      where: { spaceId: input.spaceId, acceptedAt: null, expiresAt: { gt: new Date() } },
    });
    if (open >= MAX_OPEN_SPACE_INVITES) throw new SpaceInviteLimitError();
    // Before the daily limits, so an address that cannot join never uses one up. Someone who
    // already belongs to the organization may be brought into one more of its Spaces. Accepting
    // checks again, so a domain change made meanwhile still applies.
    if (mail) await requireInvitableAddress(tx, space.organizationId, mail.to);
    const { send } = mail
      ? await invitationEmailAllowance(tx, { userId: input.userId, ...mail })
      : { send: false };
    await tx.spaceInvite.create({
      data: {
        spaceId: input.spaceId,
        tokenHash: hashInviteToken(token),
        createdByUserId: input.userId,
        expiresAt,
      },
    });
    if (!mail || !send) return undefined;
    await recordInvitationEmail(tx, {
      userId: input.userId,
      metadata: { spaceId: input.spaceId, recipient: mail.recipient },
    });
    const inviter = await tx.user.findUniqueOrThrow({
      where: { id: input.userId },
      select: { name: true },
    });
    return { to: mail.to, spaceName: space.name, inviterName: inviter.name };
  });
  return { token, expiresAt, ...(email ? { email } : {}) };
}

/** Every link not yet used stops working. */
export async function cancelSpaceInvites(prisma: PrismaClient, input: SpaceRef): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockSpaceDeletion(tx, input.spaceId);
    await requireSpaceOwner(tx, input);
    await tx.spaceInvite.deleteMany({ where: { spaceId: input.spaceId, acceptedAt: null } });
  });
}

type InviteRow = {
  id: string;
  spaceId: string;
  expiresAt: Date;
  acceptedAt: Date | null;
  acceptedByUserId: string | null;
  createdBy: { name: string };
  space: {
    name: string;
    organizationId: string;
    isDefault: boolean;
    deletingAt: Date | null;
    organization: { allowedDomains: string[]; allowGuests: boolean };
  };
};

async function findInvite(
  db: Pick<PrismaClient, "spaceInvite" | "spaceMember">,
  token: string,
  userId: string,
): Promise<{ invite: InviteRow; alreadyMember: boolean }> {
  const invite = await db.spaceInvite.findUnique({
    where: { tokenHash: hashInviteToken(token) },
    select: {
      id: true,
      spaceId: true,
      expiresAt: true,
      acceptedAt: true,
      acceptedByUserId: true,
      createdBy: { select: { name: true } },
      space: {
        select: {
          name: true,
          organizationId: true,
          isDefault: true,
          deletingAt: true,
          organization: { select: { allowedDomains: true, allowGuests: true } },
        },
      },
    },
  });
  if (!invite || invite.space.deletingAt) throw new SpaceInviteNotFoundError();
  const membership = await db.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: invite.spaceId, userId } },
    select: { id: true },
  });
  const alreadyMember = membership !== null;
  const open = invite.acceptedAt === null && invite.expiresAt > new Date();
  // The person who used a link can reopen it while they still belong to the space.
  const usedBySelf = invite.acceptedByUserId === userId && alreadyMember;
  if (!open && !usedBySelf) throw new SpaceInviteNotFoundError();
  return { invite, alreadyMember };
}

type SpaceInviteeInput = {
  token: string;
  userId: string;
  /** Whether a domain-limited organization needs the address proven; see InviteeInput. */
  requireVerifiedEmail: boolean;
};

export async function previewSpaceInvite(
  prisma: PrismaClient,
  input: SpaceInviteeInput,
): Promise<{ spaceId: string; spaceName: string; inviterName: string; alreadyMember: boolean }> {
  const { invite, alreadyMember } = await findInvite(prisma, input.token, input.userId);
  if (!alreadyMember)
    await enforceSpaceInvitePolicy(prisma, {
      organizationId: invite.space.organizationId,
      ...invite.space.organization,
      userId: input.userId,
      requireVerifiedEmail: input.requireVerifiedEmail,
    });
  return {
    spaceId: invite.spaceId,
    spaceName: invite.space.name,
    inviterName: invite.createdBy.name,
    alreadyMember,
  };
}

/**
 * Join the space a link points at. Claiming the link and adding the member
 * commit together, so a link is used at most once. Opening a link to a space
 * the person already belongs to leaves the link unused.
 */
export async function acceptSpaceInvite(
  prisma: PrismaClient,
  input: SpaceInviteeInput,
): Promise<{ spaceId: string; organizationId: string; joined: boolean }> {
  return withTransactionRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const { invite, alreadyMember } = await findInvite(tx, input.token, input.userId);
        const result = { spaceId: invite.spaceId, organizationId: invite.space.organizationId };
        if (alreadyMember) return { ...result, joined: false };
        // Avoid blocking unrelated joins in open organizations. The locked domain
        // read below checks the current policy even if it changed during the wait.
        if (
          !invite.space.organization.allowGuests ||
          invite.space.organization.allowedDomains.length
        )
          await lockOrganizationMembers(tx, invite.space.organizationId);
        await lockSpaceDeletion(tx, invite.spaceId);
        const policy = await lockJoinChecks(tx, {
          organizationId: invite.space.organizationId,
          userId: input.userId,
        });
        if (!policy) throw new SpaceInviteNotFoundError();
        // An organization join may have granted this Space while we waited.
        // Recheck the link too, before reporting an idempotent join.
        if ((await findInvite(tx, input.token, input.userId)).alreadyMember)
          return { ...result, joined: false };
        await enforceSpaceInvitePolicy(tx, {
          organizationId: invite.space.organizationId,
          ...policy,
          userId: input.userId,
          requireVerifiedEmail: input.requireVerifiedEmail,
        });
        const count = await tx.spaceMember.count({
          where: { organizationId: result.organizationId, userId: input.userId },
        });
        if (count >= MAX_SPACES_PER_MEMBER) throw new SpaceLimitError();
        const now = new Date();
        const claimed = await tx.spaceInvite.updateMany({
          where: { id: invite.id, acceptedAt: null, expiresAt: { gt: now } },
          data: { acceptedAt: now, acceptedByUserId: input.userId },
        });
        const space = await tx.space.findUnique({
          where: { id: invite.spaceId },
          select: { deletingAt: true, pausedAt: true, sharedPointAskGrant: true },
        });
        if (claimed.count !== 1 || !space || space.deletingAt) throw new SpaceInviteNotFoundError();
        if (space.sharedPointAskGrant) throw new SpaceInviteNotFoundError();
        if (space.pausedAt) throw new SpacePausedError();

        const organizationId = invite.space.organizationId;
        const existing = await tx.member.findUnique({
          where: { organizationId_userId: { organizationId, userId: input.userId } },
          select: { id: true },
        });
        if (!existing) {
          const memberId = randomUUID();
          await tx.member.create({
            data: {
              id: memberId,
              organizationId,
              userId: input.userId,
              role: GUEST_ROLE,
              createdAt: now,
            },
          });
          // A database trigger adds every new organization member to its default
          // Space. An invite opens one Space only, so undo that for any other.
          if (!invite.space.isDefault) {
            await tx.spaceMember.deleteMany({
              where: { id: `default-space-member:${memberId}`, userId: input.userId },
            });
          }
        }
        await tx.spaceMember.upsert({
          where: { spaceId_userId: { spaceId: invite.spaceId, userId: input.userId } },
          create: {
            id: randomUUID(),
            spaceId: invite.spaceId,
            organizationId,
            userId: input.userId,
            role: "member",
            createdAt: now,
          },
          // An invite into the default Space finds the trigger's row, which copied the org role.
          update: { role: "member" },
        });
        return { ...result, joined: true };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    ),
  );
}
