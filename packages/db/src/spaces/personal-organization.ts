import { personalOrganizationSlug } from "../account/bootstrap-user.js";
import { GUEST_ROLE, LIVE_ORGANIZATION } from "../billing/billing.js";
import type { Prisma, PrismaClient } from "../database/client.js";

/** True when `spaceId` is `userId`'s default personal space with no other members. */
export async function isSoloPersonalSpace(
  db: Pick<PrismaClient, "space">,
  spaceId: string,
  userId: string,
): Promise<boolean> {
  const space = await db.space.findFirst({
    where: {
      id: spaceId,
      isDefault: true,
      createdByUserId: userId,
      deletingAt: null,
      pausedAt: null,
      organization: { slug: personalOrganizationSlug(userId) },
      memberships: { some: { userId }, none: { userId: { not: userId } } },
    },
    select: { id: true },
  });
  return Boolean(space);
}

/**
 * The organization made for the user at sign-up while they have done nothing in it: nobody else
 * joined or was invited, nothing was paid, connected or installed, and its one Space holds no bots,
 * groups or messages.
 */
function untouchedPersonalOrganization(userId: string): Prisma.OrganizationWhereInput {
  return {
    ...LIVE_ORGANIZATION,
    slug: personalOrganizationSlug(userId),
    members: { every: { userId }, some: { userId } },
    invitations: { none: {} },
    OR: [{ billing: { is: null } }, { billing: { is: { subscriptionId: null, paidAt: null } } }],
    connections: { none: {} },
    modelConnections: { none: {} },
    mcpServers: { none: {} },
    secrets: { none: {} },
    agentSkills: { none: {} },
    capabilityInstalls: { none: {} },
    spaces: {
      every: {
        isDefault: true,
        threads: { none: { nextMessageSeq: { gt: 0 } } },
        bots: { none: {} },
        chatGroups: { none: {} },
        connections: { none: {} },
        invites: { none: {} },
      },
    },
  };
}

/**
 * The user's untouched sign-up organization while they belong to another one, so it stays out of
 * their list and is never where they land. Null once they use it or have nowhere else to be.
 */
export async function hiddenPersonalOrganizationId(
  db: Pick<PrismaClient, "organization" | "member">,
  userId: string,
): Promise<string | null> {
  const personal = await db.organization.findFirst({
    where: untouchedPersonalOrganization(userId),
    select: { id: true },
  });
  if (!personal) return null;
  const other = await db.member.findFirst({
    where: {
      userId,
      role: { not: GUEST_ROLE },
      organizationId: { not: personal.id },
      organization: LIVE_ORGANIZATION,
    },
    select: { id: true },
  });
  return other ? personal.id : null;
}

/** Only the inbox may span organizations. Guest Spaces keep their existing visibility. */
export async function inboxOrganizations(prisma: PrismaClient, userId: string, activeId: string) {
  const memberships = await prisma.member.findMany({
    where: {
      userId,
      user: { unifiedInbox: true },
      role: { not: GUEST_ROLE },
      organization: LIVE_ORGANIZATION,
    },
    select: { organization: { select: { id: true, name: true } } },
  });
  // A deletion in progress can leave the selected Space accessible until cleanup finishes.
  if (
    memberships.length < 2 ||
    !memberships.some(({ organization }) => organization.id === activeId)
  )
    return;
  const hidden = await hiddenPersonalOrganizationId(prisma, userId);
  const visible = memberships.filter(
    ({ organization }) => organization.id !== hidden || organization.id === activeId,
  );
  if (visible.length > 1)
    return new Map(visible.map(({ organization }) => [organization.id, organization]));
}
