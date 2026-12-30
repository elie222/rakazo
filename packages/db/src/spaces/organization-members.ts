import { randomUUID } from "node:crypto";
import type { OrganizationMember, OrganizationRole } from "@rakazo/contracts";
import {
  ClientError,
  emailMatchesAllowedDomains,
  MAX_ORGANIZATION_ALLOWED_DOMAINS,
  normalizeAllowedDomain,
} from "@rakazo/core";
import type { AuditEventInput, AuditEventTx } from "../account/audit-events.js";
import {
  bootstrapUserSpace,
  lockWorkspaceSetup,
  spaceCreationOptions,
} from "../account/bootstrap-user.js";
import { GUEST_ROLE, isOwnerRole, LIVE_ORGANIZATION } from "../billing/billing.js";
import { MemberBudgetPermissionError, monthlyMemberUsage } from "../billing/member-budget.js";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { IsolationError } from "../database/scope.js";
import { withTransactionRetry } from "../database/transaction-retry.js";
import { quarantinePointSpaces } from "./point-spaces.js";
import {
  createOwnSpace,
  lockOrganizationSpaces,
  MAX_SPACES_PER_MEMBER,
  SpaceDeletionInProgressError,
  SpaceLimitError,
} from "./spaces.js";

export const ORGANIZATION_INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Pending invitations per organization, so a mistaken or abusive batch of email stays small. */
export const MAX_PENDING_INVITATIONS = 50;
/** Invitation emails one address receives per day, from every organization together. */
export const MAX_INVITATION_EMAILS_PER_RECIPIENT_PER_DAY = 3;
/** Invitation emails one person sends per day across every organization they manage. */
export const MAX_INVITATION_EMAILS_PER_INVITER_PER_DAY = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Each invitation email, kept in the security log: no foreign keys, so deleting an organization
 * or an invitation never resets the counts. The address appears only as a keyed hash. */
const INVITATION_SENT = "organization.invitation.sent";
/** The Space each person gets when they join, theirs alone until they share it. */
const OWN_SPACE_NAME = "Personal";

const PENDING = "pending";

/** Inviting, changing roles and removing people: the owner and admins. */
export class OrganizationAdminRequiredError extends ClientError {
  constructor() {
    super("FORBIDDEN", "Only the organization's owner and admins can do that");
    this.name = "OrganizationAdminRequiredError";
  }
}

export class OrganizationMemberNotFoundError extends ClientError {
  constructor() {
    super("NOT_FOUND", "Member not found");
    this.name = "OrganizationMemberNotFoundError";
  }
}

/** One person sending more invitations in a day than anyone inviting colleagues would. */
export class OrganizationInvitationRateError extends ClientError {
  constructor() {
    super("TOO_MANY_REQUESTS", "Too many invitations today; try again tomorrow");
    this.name = "OrganizationInvitationRateError";
  }
}

export class OrganizationOwnerUnchangeableError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "The organization's owner cannot be removed or given another role");
    this.name = "OrganizationOwnerUnchangeableError";
  }
}

export class AlreadyOrganizationMemberError extends ClientError {
  constructor() {
    super("CONFLICT", "They are already a member", "ALREADY_MEMBER");
    this.name = "AlreadyOrganizationMemberError";
  }
}

export class OrganizationInvitationLimitError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "Too many pending invitations; cancel some or wait for them to expire");
    this.name = "OrganizationInvitationLimitError";
  }
}

/** One answer for unknown, expired, cancelled and used invitations, so none can be told apart. */
export class OrganizationInvitationNotFoundError extends ClientError {
  constructor() {
    super("NOT_FOUND", "This invitation is invalid or has expired");
    this.name = "OrganizationInvitationNotFoundError";
  }
}

/** Never names the address it went to: whoever holds the link may not own it. */
export class OrganizationInvitationEmailError extends ClientError {
  constructor(unverified = false) {
    super(
      "FORBIDDEN",
      unverified
        ? "Verify your email address to accept this invitation"
        : "Sign in with the email address this invitation was sent to",
      unverified ? "EMAIL_NOT_VERIFIED" : "INVITATION_EMAIL_MISMATCH",
    );
    this.name = "OrganizationInvitationEmailError";
  }
}

class InvalidOrganizationDomainError extends ClientError {
  constructor(tooMany = false) {
    super(
      "BAD_REQUEST",
      tooMany
        ? `Add at most ${MAX_ORGANIZATION_ALLOWED_DOMAINS} allowed domains`
        : "Enter a domain such as example.com",
      "INVALID_ALLOWED_DOMAIN",
    );
    this.name = "InvalidOrganizationDomainError";
  }
}

/**
 * An address outside the organization's allowed domains. Whoever was invited never learns which
 * domains those are; only the people who manage the organization see the list.
 */
class OrganizationDomainNotAllowedError extends ClientError {
  constructor(audience: "invitee" | "manager") {
    super(
      "FORBIDDEN",
      audience === "invitee"
        ? "Your email domain is not allowed to join this organization"
        : "Only email addresses on this organization's allowed domains can be invited",
      "EMAIL_DOMAIN_NOT_ALLOWED",
    );
    this.name = "OrganizationDomainNotAllowedError";
  }
}

class GuestsDisabledError extends ClientError {
  constructor() {
    super("FORBIDDEN", "Only organization members can join this Space");
    this.name = "GuestsDisabledError";
  }
}

/** Account deletion while others still depend on the organization the account owns. */
export class OwnedOrganizationHasMembersError extends ClientError {
  constructor() {
    super("CONFLICT", "Remove the other members of your organization before deleting your account");
    this.name = "OwnedOrganizationHasMembersError";
  }
}

/** The role shown and checked for a stored Better Auth role; guests are never listed. */
export function organizationRole(role: string): OrganizationRole {
  if (isOwnerRole(role)) return "owner";
  return role.split(",").some((value) => value.trim() === "admin") ? "admin" : "member";
}

/** Serializes one organization's membership changes, so each check holds until it commits. */
export async function lockOrganizationMembers(
  tx: Prisma.TransactionClient,
  organizationId: string,
) {
  await lockKey(tx, `organization-members:${organizationId}`);
}

async function memberRole(
  db: Pick<PrismaClient, "member">,
  organizationId: string,
  userId: string,
): Promise<OrganizationRole | null> {
  const member = await db.member.findFirst({
    where: { organizationId, userId, role: { not: GUEST_ROLE }, organization: LIVE_ORGANIZATION },
    select: { role: true },
  });
  return member ? organizationRole(member.role) : null;
}

/** Throws `IsolationError` for a non-member, so the organization's existence stays private. */
export async function requireOrganizationManager(
  db: Pick<PrismaClient, "member">,
  organizationId: string,
  userId: string,
): Promise<OrganizationRole> {
  const role = await memberRole(db, organizationId, userId);
  if (!role) throw new IsolationError();
  if (role === "member") throw new OrganizationAdminRequiredError();
  return role;
}

export async function setMemberBudget(
  prisma: PrismaClient,
  input: {
    organizationId: string;
    userId: string;
    memberUserId: string;
    budgetCents: number | null;
    recordAudit: (tx: AuditEventTx, event: AuditEventInput) => Promise<unknown>;
  },
) {
  const { organizationId, userId, memberUserId, budgetCents } = input;
  await prisma.$transaction(async (tx) => {
    await lockOrganizationMembers(tx, organizationId);
    const actor = await requireOrganizationManager(tx, organizationId, userId);
    const role = await memberRole(tx, organizationId, memberUserId);
    if (!role) throw new OrganizationMemberNotFoundError();
    if (actor !== "owner" && (role === "owner" || userId === memberUserId))
      throw new MemberBudgetPermissionError();
    await tx.$queryRaw`SELECT "organizationId" FROM model_credit_accounts WHERE "organizationId"=${organizationId} FOR UPDATE`;
    await tx.member.update({
      where: { organizationId_userId: { organizationId, userId: memberUserId } },
      data: { monthlyCreditBudgetCents: budgetCents },
    });
    await input.recordAudit(tx, {
      action: "organization.member.budget_changed",
      actor: { type: "user", id: userId },
      organizationId,
      target: { type: "user", id: memberUserId },
      metadata: { budgetCents },
    });
  });
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function listOrganizationMembers(
  prisma: PrismaClient,
  input: { organizationId: string; userId: string },
): Promise<{
  members: OrganizationMember[];
  invitations: Array<{ id: string; email: string; expiresAt: Date }>;
  canManage: boolean;
  allowedDomains: string[];
}> {
  const role = await memberRole(prisma, input.organizationId, input.userId);
  if (!role) throw new IsolationError();
  const canManage = role !== "member";
  const [rows, invitations, organization, report] = await Promise.all([
    prisma.member.findMany({
      where: {
        organizationId: input.organizationId,
        ...(canManage ? {} : { role: { not: GUEST_ROLE } }),
      },
      select: {
        monthlyCreditBudgetCents: true,
        userId: true,
        role: true,
        user: { select: { name: true, email: true, image: true } },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    canManage
      ? prisma.invitation.findMany({
          where: {
            organizationId: input.organizationId,
            status: PENDING,
            expiresAt: { gt: new Date() },
          },
          select: { id: true, email: true, expiresAt: true },
          orderBy: { createdAt: "asc" },
        })
      : [],
    prisma.organization.findUniqueOrThrow({
      where: { id: input.organizationId },
      select: { allowedDomains: true },
    }),
    canManage ? monthlyMemberUsage(prisma, input.organizationId) : undefined,
  ]);
  const rank = (person: OrganizationMember) =>
    person.guest ? 3 : person.role === "owner" ? 0 : person.role === "admin" ? 1 : 2;
  const members = rows
    .map((row): OrganizationMember => {
      const memberRole = organizationRole(row.role);
      const manageable = canManage && memberRole !== "owner" && row.userId !== input.userId;
      return {
        userId: row.userId,
        ...row.user,
        ...(report && row.role !== GUEST_ROLE
          ? {
              monthlyUsage: {
                ...report(row.userId, row.monthlyCreditBudgetCents),
                editable: role === "owner" || manageable,
              },
            }
          : {}),
        role: memberRole,
        ...(row.role === GUEST_ROLE ? { guest: true } : {}),
        manageable,
        // Removing again also finishes a member removal interrupted after revocation.
        roleChangeable: manageable && row.role !== GUEST_ROLE,
      };
    })
    .sort((a, b) => rank(a) - rank(b));
  return { members, invitations, canManage, allowedDomains: organization.allowedDomains };
}

/**
 * Owner and admins. Changes the allowed domains from what they are now, under the members' lock,
 * so two managers editing at once each change only the domain they meant. People who already
 * belong stay, and a pending invitation outside the list is refused when opened, so one that a
 * later domain allows again still works. A real change is audited in the same transaction.
 */
async function changeAllowedDomains(
  prisma: PrismaClient,
  input: AllowedDomainEdit,
  operation: "add" | "remove",
  change: (current: string[]) => string[],
): Promise<{ allowedDomains: string[]; changed: boolean }> {
  return prisma.$transaction(async (tx) => {
    await lockOrganizationMembers(tx, input.organizationId);
    await requireOrganizationManager(tx, input.organizationId, input.userId);
    const { allowedDomains: current } = await tx.organization.findUniqueOrThrow({
      where: { id: input.organizationId },
      select: { allowedDomains: true },
    });
    const domains = change(current);
    if (domains === current) return { allowedDomains: current, changed: false };
    await tx.organization.update({
      where: { id: input.organizationId },
      data: { allowedDomains: domains },
    });
    await input.recordAudit(tx, {
      action: "organization.allowed_domains.updated",
      actor: { type: "user", id: input.userId },
      organizationId: input.organizationId,
      target: { type: "organization", id: input.organizationId },
      metadata: {
        operation,
        domain: input.domain,
        domains: domains.length,
      },
    });
    return { allowedDomains: domains, changed: true };
  });
}

type AllowedDomainEdit = {
  organizationId: string;
  userId: string;
  domain: string;
  /** `recordAuditEventInTransaction`, passed in because the audit module imports this one. */
  recordAudit: (tx: AuditEventTx, event: AuditEventInput) => Promise<void>;
};

/** Limits who may join from now on to addresses on this domain too; adding one twice is a no-op. */
export async function addOrganizationAllowedDomain(
  prisma: PrismaClient,
  input: AllowedDomainEdit,
): Promise<{ allowedDomains: string[]; changed: boolean }> {
  const domain = normalizeAllowedDomain(input.domain);
  if (!domain) throw new InvalidOrganizationDomainError();
  return changeAllowedDomains(prisma, { ...input, domain }, "add", (current) => {
    if (current.includes(domain)) return current;
    if (current.length >= MAX_ORGANIZATION_ALLOWED_DOMAINS)
      throw new InvalidOrganizationDomainError(true);
    return [...current, domain];
  });
}

/** Stops allowing one domain; removing the last lets anyone be invited again. */
export async function removeOrganizationAllowedDomain(
  prisma: PrismaClient,
  input: AllowedDomainEdit,
): Promise<{ allowedDomains: string[]; changed: boolean }> {
  // A stored value that would not pass today's rules can still be removed.
  const domain = normalizeAllowedDomain(input.domain) ?? input.domain.trim().toLowerCase();
  return changeAllowedDomains(prisma, { ...input, domain }, "remove", (current) =>
    current.includes(domain) ? current.filter((allowed) => allowed !== domain) : current,
  );
}

/** Serialize invitations for the same person even before a membership row exists. */
export async function lockJoinChecks(
  tx: Prisma.TransactionClient,
  input: { organizationId: string; userId: string },
) {
  await lockKey(tx, `organization-join:${input.organizationId}:${input.userId}`);
  const [organization] = await tx.$queryRaw<
    Array<{ allowedDomains: string[]; allowGuests: boolean }>
  >`
    SELECT o."allowedDomains", o."allowGuests" FROM "organization" o
    JOIN "user" u ON u.id = ${input.userId} AND u."deactivatedAt" IS NULL
    WHERE o.id = ${input.organizationId} FOR SHARE OF o, u
  `;
  if (!organization) return null;
  // Manual additions, Space creation and rollout take this row lock before counting.
  await tx.$queryRaw`
    SELECT id FROM "member"
    WHERE "organizationId" = ${input.organizationId} AND "userId" = ${input.userId}
    FOR UPDATE
  `;
  return organization;
}

/** An existing member can always be invited into another Space in their organization. */
export async function requireInvitableAddress(
  tx: Prisma.TransactionClient,
  organizationId: string,
  email: string,
): Promise<void> {
  const { allowedDomains, allowGuests } = await tx.organization.findUniqueOrThrow({
    where: { id: organizationId },
    select: { allowedDomains: true, allowGuests: true },
  });
  if (allowGuests && emailMatchesAllowedDomains(email, allowedDomains)) return;
  // Prisma's insensitive equals uses ILIKE, where "_" is a wildcard.
  const [member] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT m.id FROM "member" m JOIN "user" u ON u.id = m."userId"
    WHERE m."organizationId" = ${organizationId} AND m.role <> ${GUEST_ROLE}
      AND lower(u.email) = lower(${email})
    LIMIT 1
  `;
  if (member) return;
  if (!allowGuests) throw new GuestsDisabledError();
  throw new OrganizationDomainNotAllowedError("manager");
}

/**
 * Someone joining from outside an organization that limits its domains needs an address on one
 * of them, proven when the server sends email. Its own members may join any of its Spaces.
 */
export async function enforceSpaceInvitePolicy(
  db: Pick<PrismaClient, "member" | "user">,
  input: {
    organizationId: string;
    allowedDomains: readonly string[];
    allowGuests: boolean;
    userId: string;
    requireVerifiedEmail: boolean;
  },
): Promise<void> {
  if (input.allowGuests && input.allowedDomains.length === 0) return;
  const member = await db.member.findFirst({
    where: {
      organizationId: input.organizationId,
      userId: input.userId,
      role: { not: GUEST_ROLE },
    },
    select: { id: true },
  });
  if (member) return;
  if (!input.allowGuests) throw new GuestsDisabledError();
  const user = await db.user.findUnique({
    where: { id: input.userId },
    select: { email: true, emailVerified: true },
  });
  if (!user || !emailMatchesAllowedDomains(user.email, input.allowedDomains))
    throw new OrganizationDomainNotAllowedError("invitee");
  if (input.requireVerifiedEmail && !user.emailVerified)
    throw new OrganizationInvitationEmailError(true);
}

/** Holds a transaction-scoped lock on `key` until the transaction ends. */
async function lockKey(tx: Prisma.TransactionClient, key: string) {
  await tx.$queryRaw(Prisma.sql`
    SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text AS "lock"
  `);
}

/**
 * Whether one more invitation email may go to an address now, from an organization or a Space:
 * the daily limits count every one. Only someone whose own address is proven sends mail in the
 * server's name (`mayEmail`); anyone else shares the link by hand. Past the address's limit
 * nothing is emailed, and past the inviter's the invitation is refused. Takes the inviter's and
 * the address's locks, so two invitations at once cannot both take the last email allowed.
 */
export async function invitationEmailAllowance(
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    /** The address as a hash keyed with a server secret, as the security log names it. */
    recipient: string;
    sendsEmail: boolean;
  },
): Promise<{ mayEmail: boolean; send: boolean }> {
  await lockKey(tx, `invitation-sender:${input.userId}`);
  await lockKey(tx, `invitation-recipient:${input.recipient}`);
  const today = { gt: new Date(Date.now() - DAY_MS) };
  const [inviter, toRecipient, byInviter] = await Promise.all([
    tx.user.findUniqueOrThrow({ where: { id: input.userId }, select: { emailVerified: true } }),
    tx.securityEvent.count({
      where: {
        type: INVITATION_SENT,
        createdAt: today,
        metadata: { path: ["recipient"], equals: input.recipient },
      },
    }),
    tx.securityEvent.count({
      where: { type: INVITATION_SENT, userId: input.userId, createdAt: today },
    }),
  ]);
  const mayEmail = input.sendsEmail && inviter.emailVerified;
  const send = mayEmail && toRecipient < MAX_INVITATION_EMAILS_PER_RECIPIENT_PER_DAY;
  if (send && byInviter >= MAX_INVITATION_EMAILS_PER_INVITER_PER_DAY)
    throw new OrganizationInvitationRateError();
  return { mayEmail, send };
}

/** Each invitation email allowed, recorded in the transaction that allows it. */
export async function recordInvitationEmail(
  tx: Prisma.TransactionClient,
  input: { userId: string; metadata: { recipient: string } & Record<string, string> },
): Promise<void> {
  await tx.securityEvent.create({
    data: { type: INVITATION_SENT, userId: input.userId, metadata: input.metadata },
  });
}

/**
 * Owner and admins. Inviting the same address again replaces its pending invitation with a new
 * one, which is how a lost email is resent. With `sendsEmail`, each email is recorded as it is
 * allowed, in the same transaction, and the daily limits count those records: resending,
 * cancelling or deleting the organization never resets them. Past an address's limit nothing is
 * emailed: its pending invitation, or a new one, is returned unsent for its link to be shared by
 * hand.
 */
export async function createOrganizationInvitation(
  prisma: PrismaClient,
  input: {
    organizationId: string;
    userId: string;
    email: string;
    sendsEmail: boolean;
    /** Names the address in the security log: a hash keyed with a server secret. */
    recipientKey: (email: string) => string;
  },
): Promise<{
  id: string;
  email: string;
  organizationName: string;
  inviterName: string;
  /** False past the address's limit, when the pending invitation comes back unchanged. */
  created: boolean;
  /** Whether to email it now; false past the address's limit or without email delivery. */
  send: boolean;
}> {
  const email = normalizeEmail(input.email);
  const recipient = input.recipientKey(email);
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      await lockOrganizationMembers(tx, input.organizationId);
      await requireOrganizationManager(tx, input.organizationId, input.userId);
      const existing = await tx.member.findFirst({
        where: {
          organizationId: input.organizationId,
          role: { not: GUEST_ROLE },
          user: { email: { equals: email, mode: "insensitive" } },
        },
        select: { id: true },
      });
      if (existing) throw new AlreadyOrganizationMemberError();
      const organization = await tx.organization.findUniqueOrThrow({
        where: { id: input.organizationId },
        select: { name: true, allowedDomains: true },
      });
      // Before the daily limits, so an address that cannot join never uses one up.
      if (!emailMatchesAllowedDomains(email, organization.allowedDomains))
        throw new OrganizationDomainNotAllowedError("manager");
      const { mayEmail, send } = await invitationEmailAllowance(tx, {
        userId: input.userId,
        recipient,
        sendsEmail: input.sendsEmail,
      });
      const now = new Date();
      const [inviter, pending, open] = await Promise.all([
        tx.user.findUniqueOrThrow({ where: { id: input.userId }, select: { name: true } }),
        tx.invitation.findFirst({
          where: {
            organizationId: input.organizationId,
            email,
            status: PENDING,
            expiresAt: { gt: now },
          },
          select: { id: true },
        }),
        tx.invitation.count({
          where: { organizationId: input.organizationId, status: PENDING, expiresAt: { gt: now } },
        }),
      ]);
      const names = { organizationName: organization.name, inviterName: inviter.name };
      // Past the address's limit nothing is emailed, but the inviter still gets a link to share:
      // the pending one, or a new one when another invitation used the limit up.
      if (mayEmail && !send && pending)
        return { id: pending.id, email, ...names, created: false, send: false };
      if (!pending && open >= MAX_PENDING_INVITATIONS) throw new OrganizationInvitationLimitError();
      // Its link stops working: the new invitation carries the new one.
      await tx.invitation.updateMany({
        where: { organizationId: input.organizationId, email, status: PENDING },
        data: { status: "canceled" },
      });
      const id = randomUUID();
      await tx.invitation.create({
        data: {
          id,
          organizationId: input.organizationId,
          email,
          role: "member",
          status: PENDING,
          expiresAt: new Date(now.getTime() + ORGANIZATION_INVITATION_TTL_MS),
          createdAt: now,
          inviterId: input.userId,
        },
      });
      if (send)
        await recordInvitationEmail(tx, {
          userId: input.userId,
          metadata: { organizationId: input.organizationId, recipient },
        });
      return { id, email, ...names, created: true, send };
    }),
  );
}

export async function cancelOrganizationInvitation(
  prisma: PrismaClient,
  input: { organizationId: string; userId: string; invitationId: string },
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await lockOrganizationMembers(tx, input.organizationId);
    await requireOrganizationManager(tx, input.organizationId, input.userId);
    const { count } = await tx.invitation.updateMany({
      where: { id: input.invitationId, organizationId: input.organizationId, status: PENDING },
      data: { status: "canceled" },
    });
    return count > 0;
  });
}

type InvitationRow = {
  id: string;
  organizationId: string;
  email: string;
  role: string | null;
  organization: { name: string; allowedDomains: string[] };
  user: { name: string };
};

type InviteeInput = {
  invitationId: string;
  userId: string;
  /**
   * Whether the account must have proved it receives the address's mail. Set when the server
   * sends email, so every account could have; without email delivery nobody is verified, and the
   * unguessable link sent to that address stands in for the proof.
   */
  requireVerifiedEmail: boolean;
};

/** A pending, unexpired invitation to a live organization, for the signed-in invitee only. */
async function findInvitation(
  db: Pick<PrismaClient, "invitation" | "user">,
  input: InviteeInput,
): Promise<InvitationRow> {
  const invitation = await db.invitation.findFirst({
    where: {
      id: input.invitationId,
      status: PENDING,
      expiresAt: { gt: new Date() },
      organization: LIVE_ORGANIZATION,
    },
    select: {
      id: true,
      organizationId: true,
      email: true,
      role: true,
      organization: { select: { name: true, allowedDomains: true } },
      user: { select: { name: true } },
    },
  });
  if (!invitation) throw new OrganizationInvitationNotFoundError();
  const user = await db.user.findUnique({
    where: { id: input.userId },
    select: { email: true, emailVerified: true },
  });
  if (!user || normalizeEmail(user.email) !== invitation.email)
    throw new OrganizationInvitationEmailError();
  if (input.requireVerifiedEmail && !user.emailVerified)
    throw new OrganizationInvitationEmailError(true);
  if (!emailMatchesAllowedDomains(user.email, invitation.organization.allowedDomains))
    throw new OrganizationDomainNotAllowedError("invitee");
  return invitation;
}

export async function previewOrganizationInvitation(
  prisma: PrismaClient,
  input: InviteeInput,
): Promise<{ organizationName: string; inviterName: string }> {
  const invitation = await findInvitation(prisma, input);
  return { organizationName: invitation.organization.name, inviterName: invitation.user.name };
}

export async function lockOrganizationJoin(
  tx: Prisma.TransactionClient,
  organizationId: string,
  input: { userId: string },
) {
  await lockOrganizationMembers(tx, organizationId);
  // A Space created here waits for, or is refused by, a deletion of the organization.
  await lockOrganizationSpaces(tx, organizationId);
  const policy = await lockJoinChecks(tx, { organizationId, userId: input.userId });
  if (!policy) return null;
  // Row-locked, after the locks above as deletions take them. An owner's account deletion
  // claims this Space before checking who else belongs, so its claim either waits for this
  // join and then sees it, or this join sees the claim and is refused.
  const [live] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM spaces
    WHERE "organizationId" = ${organizationId} AND "isDefault" AND "deletingAt" IS NULL
    FOR SHARE
  `;
  if (!live) return null;
  await lockWorkspaceSetup(tx, input.userId);
  return policy.allowedDomains;
}

export async function addOrganizationMember(
  tx: Prisma.TransactionClient,
  organizationId: string,
  input: { userId: string; firstSignIn?: boolean },
  role: OrganizationRole,
) {
  const existing = await tx.member.findUnique({
    where: { organizationId_userId: { organizationId, userId: input.userId } },
    select: { id: true, role: true },
  });
  if (existing && existing.role !== GUEST_ROLE) throw new AlreadyOrganizationMemberError();
  if (existing) {
    // Promotion would keep an already claimed Space alive after its resources were removed.
    const deleting = await tx.spaceMember.findFirst({
      where: { organizationId, userId: input.userId, space: { deletingAt: { not: null } } },
      select: { id: true },
    });
    if (deleting) throw new SpaceDeletionInProgressError();
    await tx.member.update({ where: { id: existing.id }, data: { role } });
  } else {
    const memberId = randomUUID();
    await tx.member.create({
      data: {
        id: memberId,
        organizationId,
        userId: input.userId,
        role,
        createdAt: new Date(),
      },
    });
    // A database trigger adds every new member to the default Space, which is the owner's
    // own; a new member starts with none of anyone else's Spaces.
    await tx.spaceMember.deleteMany({
      where: { id: `default-space-member:${memberId}`, userId: input.userId },
    });
  }
  // The member lock serializes additions. Keep departures from making a counted
  // Space appear missing in the next read under Read Committed.
  const memberships = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM space_members
    WHERE "organizationId" = ${organizationId} AND "userId" = ${input.userId}
    ORDER BY id FOR KEY SHARE
  `;
  const existingCount = memberships.length;
  // Hold the selected rows through insertion so a pause or deletion cannot overtake the join.
  const managed = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT s.id FROM spaces s
    WHERE s."organizationId" = ${organizationId} AND NOT s."isDefault"
      AND s."deletingAt" IS NULL AND s."pausedAt" IS NULL AND s."enrollOrganizationMembers"
      AND NOT EXISTS (
        SELECT 1 FROM space_members m WHERE m."spaceId" = s.id AND m."userId" = ${input.userId}
      )
    ORDER BY s.id FOR SHARE OF s
  `;
  // An upgraded guest can land in an existing Space if sharing fills the last slot.
  // A new member always needs room for their own Space.
  const total = existingCount + managed.length;
  if (total > MAX_SPACES_PER_MEMBER || (total === MAX_SPACES_PER_MEMBER && !existingCount))
    throw new SpaceLimitError();
  let landing: string | undefined;
  if (total === MAX_SPACES_PER_MEMBER) {
    const [available] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT s.id FROM space_members m JOIN spaces s ON s.id = m."spaceId"
      WHERE m."organizationId" = ${organizationId} AND m."userId" = ${input.userId}
        AND s."pausedAt" IS NULL AND s."deletingAt" IS NULL
      ORDER BY m."createdAt", m.id LIMIT 1 FOR SHARE OF s, m
    `;
    landing = available?.id ?? managed[0]?.id;
    if (!landing) throw new SpaceLimitError();
  }
  // Memory keys commit independently. Check capacity before seeding either workspace.
  if (input.firstSignIn) await bootstrapUserSpace(tx, { id: input.userId });
  const spaceId =
    landing ??
    (await createOwnSpace(tx, {
      organizationId,
      userId: input.userId,
      name: OWN_SPACE_NAME,
    }));
  await tx.spaceMember.createMany({
    data: managed.map(({ id }) => ({
      id: randomUUID(),
      organizationId,
      spaceId: id,
      userId: input.userId,
      role: "member",
      createdAt: new Date(),
    })),
  });
  return { organizationId, spaceId, enrolledSpaceIds: managed.map(({ id }) => id) };
}

/**
 * Joins the organization an invitation is for. Claiming the invitation and adding the member
 * commit together, so it is used at most once. New members land in their own Space
 * and join the Spaces explicitly shared with the organization.
 */
export async function acceptOrganizationInvitation(
  prisma: PrismaClient,
  input: InviteeInput,
): Promise<{ organizationId: string; spaceId: string; enrolledSpaceIds: string[] }> {
  return withTransactionRetry(() =>
    prisma.$transaction(
      async (tx) => {
        // Reject invalid links before contending with other membership changes.
        const { organizationId } = await findInvitation(tx, input);
        if (!(await lockOrganizationJoin(tx, organizationId, input)))
          throw new OrganizationInvitationNotFoundError();
        // Validate the invitation and address under the locks. Read committed also sees
        // sharing changes and first checkouts that commit while this join waits.
        const invitation = await findInvitation(tx, input);
        const claimed = await tx.invitation.updateMany({
          where: {
            id: invitation.id,
            organizationId,
            status: PENDING,
            expiresAt: { gt: new Date() },
          },
          data: { status: "accepted" },
        });
        if (claimed.count !== 1) throw new OrganizationInvitationNotFoundError();
        const role = organizationRole(invitation.role ?? "member");
        return addOrganizationMember(tx, organizationId, { userId: input.userId }, role);
      },
      {
        ...spaceCreationOptions(prisma),
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      },
    ),
  );
}

/** Owner and admins, between admin and member. The owner's role never changes. */
export async function setOrganizationMemberRole(
  prisma: PrismaClient,
  input: { organizationId: string; userId: string; memberUserId: string; role: "admin" | "member" },
): Promise<{ email: string; previousRole: OrganizationRole }> {
  return prisma.$transaction(async (tx) => {
    await lockOrganizationMembers(tx, input.organizationId);
    await requireOrganizationManager(tx, input.organizationId, input.userId);
    const target = await memberRole(tx, input.organizationId, input.memberUserId);
    if (!target) throw new OrganizationMemberNotFoundError();
    if (target === "owner") throw new OrganizationOwnerUnchangeableError();
    const { user } = await tx.member.update({
      where: {
        organizationId_userId: { organizationId: input.organizationId, userId: input.memberUserId },
      },
      data: { role: input.role },
      select: { user: { select: { email: true } } },
    });
    // Someone who can no longer invite leaves no invitation of theirs open.
    if (input.role === "member") await cancelInvitationsBy(tx, input);
    return { email: user.email, previousRole: target };
  });
}

/** Withdraws the pending invitations someone sent to an organization, once they cannot invite. */
async function cancelInvitationsBy(
  tx: Prisma.TransactionClient,
  input: { organizationId: string; memberUserId: string },
) {
  await tx.invitation.updateMany({
    where: { organizationId: input.organizationId, inviterId: input.memberUserId, status: PENDING },
    data: { status: "canceled" },
  });
}

/**
 * The first step of a removal, before any of the person's Spaces change hands: they become a
 * guest at once, so from here they can no longer create Spaces in the organization, be added to
 * its Spaces, or spend its credits, and leaving each Space then finishes the removal. A removal
 * that stopped part way is finished by asking again, which finds them a guest already.
 */
export async function revokeOrganizationMember(
  prisma: PrismaClient,
  input: { organizationId: string; userId: string; memberUserId: string },
): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      await lockOrganizationMembers(tx, input.organizationId);
      await requireOrganizationManager(tx, input.organizationId, input.userId);
      if (input.memberUserId === input.userId) throw new OrganizationAdminRequiredError();
      const target = await tx.member.findUnique({
        where: {
          organizationId_userId: {
            organizationId: input.organizationId,
            userId: input.memberUserId,
          },
        },
        select: { role: true },
      });
      if (!target) throw new OrganizationMemberNotFoundError();
      if (isOwnerRole(target.role)) throw new OrganizationOwnerUnchangeableError();
      await quarantinePointSpaces(tx, input.organizationId, input.memberUserId);
      if (target.role !== GUEST_ROLE)
        await tx.member.update({
          where: {
            organizationId_userId: {
              organizationId: input.organizationId,
              userId: input.memberUserId,
            },
          },
          data: { role: GUEST_ROLE },
        });
      await cancelInvitationsBy(tx, input);
      // Nor can an invitation sent to them before bring them back.
      const removed = await tx.user.findUnique({
        where: { id: input.memberUserId },
        select: { email: true },
      });
      if (removed)
        await tx.invitation.updateMany({
          where: {
            organizationId: input.organizationId,
            email: normalizeEmail(removed.email),
            status: PENDING,
          },
          data: { status: "canceled" },
        });
    },
    spaceCreationOptions(prisma, 2),
  );
}

/** The last step: a removed person who belongs to no Space there any more is no longer listed. */
export async function forgetRevokedMember(
  prisma: Pick<PrismaClient, "member">,
  input: { organizationId: string; memberUserId: string },
): Promise<void> {
  await prisma.member.deleteMany({
    where: {
      organizationId: input.organizationId,
      userId: input.memberUserId,
      role: GUEST_ROLE,
      spaceMemberships: { none: {} },
    },
  });
}

/** Organizations where the user is a full member, including those they own. */
export async function fullMembershipOrganizationIds(
  prisma: Pick<PrismaClient, "member">,
  userId: string,
): Promise<string[]> {
  const memberships = await prisma.member.findMany({
    where: { userId, role: { not: GUEST_ROLE } },
    select: { organizationId: true },
  });
  return memberships.map((membership) => membership.organizationId);
}

/**
 * Refuses deleting the account of an organization's only owner while other people still belong
 * to it, since nobody would be left to manage it.
 */
export async function assertNoOwnedOrganizationWithMembers(
  prisma: Pick<PrismaClient, "member">,
  userId: string,
): Promise<void> {
  const owned = await prisma.member.findMany({
    where: { userId, role: { contains: "owner" } },
    select: {
      organization: {
        select: {
          members: {
            where: { userId: { not: userId }, role: { not: GUEST_ROLE } },
            select: { role: true },
          },
        },
      },
    },
  });
  const ownerless = owned.some(
    ({ organization }) =>
      organization.members.length > 0 &&
      !organization.members.some((member) => isOwnerRole(member.role)),
  );
  if (ownerless) throw new OwnedOrganizationHasMembersError();
}
