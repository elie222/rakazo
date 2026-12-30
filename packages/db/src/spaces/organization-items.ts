import { ClientError } from "@rakazo/core";
import { GUEST_ROLE, LIVE_ORGANIZATION } from "../billing/billing.js";
import type { PrismaClient } from "../database/client.js";
import { lockRows } from "../database/row-locks.js";
import type { Prisma } from "../generated/prisma/client.js";
import { availableInSpace, itemSecretIn } from "./availability.js";
import { lockOrganizationMembers, organizationRole } from "./organization-members.js";

type Scope = { spaceId: string; userId: string };

function sharingMember(scope: Scope) {
  return { userId: scope.userId, role: { not: GUEST_ROLE } };
}

/**
 * An organization's item: every member's agents can use it in each Space of the organization.
 * Guests, who only belong to Spaces they were invited to, never reach it.
 */
export function organizationItemIn(scope: Scope) {
  return {
    organization: {
      AND: [
        LIVE_ORGANIZATION,
        { spaces: { some: { id: scope.spaceId } } },
        { members: { some: sharingMember(scope) } },
      ],
    },
  };
}

export function organizationModelConnectionIn(scope: Scope, selectedId?: string) {
  return {
    organization: {
      AND: [
        LIVE_ORGANIZATION,
        {
          spaces: {
            some: {
              id: scope.spaceId,
              deletingAt: null,
              memberships: {
                some: {
                  userId: scope.userId,
                  member: { role: { not: GUEST_ROLE } },
                  ...(selectedId ? { organizationModelConnectionId: selectedId } : {}),
                },
              },
            },
          },
        },
      ],
    },
  };
}

/** The managed app connections available to a member in this Space. */
export function connectionIn(scope: Scope) {
  return { OR: [{ spaceId: scope.spaceId, userId: scope.userId }, organizationItemIn(scope)] };
}

// The plugin policy also applies to guests, even though they cannot use shared items.
async function sharingContext(db: Pick<PrismaClient, "space">, scope: Scope) {
  const space = await db.space.findFirst({
    where: { id: scope.spaceId, organization: LIVE_ORGANIZATION },
    select: {
      organizationId: true,
      organization: {
        select: {
          allowPersonalPlugins: true,
          members: {
            where: sharingMember(scope),
            select: { id: true },
            take: 1,
          },
        },
      },
    },
  });
  return {
    organizationId: space?.organization.members.length ? space.organizationId : null,
    allowPersonalPlugins: space?.organization.allowPersonalPlugins ?? false,
  };
}

/**
 * The organization whose items `organizationItemIn` matches for this member in this Space.
 * Filtering lists by its id instead lets Postgres read each side of the OR through an index.
 */
export async function sharingOrganizationId(
  db: Pick<PrismaClient, "space">,
  scope: Scope,
): Promise<string | null> {
  return (await sharingContext(db, scope)).organizationId;
}

/** `connectionIn` for lists: the same rows, read through indexes. */
export async function connectionListIn(db: Pick<PrismaClient, "space">, scope: Scope) {
  return (await agentListFilters(db, scope)).connections;
}

/** One membership and plugin policy snapshot for both lists in a turn. */
export async function agentListFilters(db: Pick<PrismaClient, "space">, scope: Scope) {
  const { organizationId, allowPersonalPlugins } = await sharingContext(db, scope);
  const connections = {
    OR: [
      { spaceId: scope.spaceId, userId: scope.userId },
      ...(organizationId ? [{ organizationId }] : []),
    ],
  };
  const skills = {
    ...personalOrManagedOrganizationItemIn(scope, organizationId),
    ...(!allowPersonalPlugins ? { NOT: { source: "plugin", organizationId: null } } : {}),
  };
  return { connections, skills };
}

/** The items a member's agents can use in this Space: their own and the organization's. */
export function personalOrOrganizationItemIn(scope: Scope) {
  return { OR: [availableInSpace(scope), organizationItemIn(scope)] };
}

/** An organization's MCP server reaches every Space of it, or only those its admins chose. */
export function organizationServerIn(scope: Scope) {
  return {
    ...organizationItemIn(scope),
    OR: [{ organizationWide: true }, { organizationSpaces: { some: { spaceId: scope.spaceId } } }],
  } satisfies Prisma.McpServerWhereInput;
}

/** The MCP servers a member's agents can use in this Space: their own and the organization's. */
export function mcpServerIn(scope: Scope) {
  return {
    OR: [availableInSpace(scope), organizationServerIn(scope)],
  } satisfies Prisma.McpServerWhereInput;
}

/** A server's secret, which is the member's own or, for an organization's server, the organization's. */
export function serverSecretIn(scope: Scope) {
  return { OR: [itemSecretIn(scope), organizationItemIn(scope)] };
}

/** The organization of this Space when the member is its owner or an admin, who manage what it shares. */
export async function managedOrganizationId(
  db: Pick<PrismaClient, "space" | "member">,
  scope: Scope,
): Promise<string | null> {
  const space = await db.space.findUnique({
    where: { id: scope.spaceId, deletingAt: null },
    select: { organizationId: true },
  });
  if (!space) return null;
  const member = await db.member.findFirst({
    where: {
      organizationId: space.organizationId,
      userId: scope.userId,
      role: { not: GUEST_ROLE },
      organization: LIVE_ORGANIZATION,
    },
    select: { role: true },
  });
  return member && organizationRole(member.role) !== "member" ? space.organizationId : null;
}

/** Filter before resolving a name, so a disabled personal plugin cannot shadow a shared skill. */
export async function availableSkillsIn(db: Pick<PrismaClient, "space">, scope: Scope) {
  return (await agentListFilters(db, scope)).skills;
}

/** Hold authorization through an organization item write. */
export async function lockManagedOrganization(tx: Prisma.TransactionClient, scope: Scope) {
  const space = await tx.space.findUnique({
    where: { id: scope.spaceId },
    select: { organizationId: true },
  });
  if (!space) return null;
  await lockOrganizationMembers(tx, space.organizationId);
  const defaultSpace = await tx.space.findFirst({
    where: { organizationId: space.organizationId, isDefault: true, deletingAt: null },
    select: { id: true },
  });
  if (!defaultSpace) return null;
  await lockRows(tx, { spaces: defaultSpace.id }, { mode: "share" });
  const live = await tx.space.findFirst({
    where: { id: defaultSpace.id, isDefault: true, deletingAt: null },
    select: { id: true },
  });
  return live ? managedOrganizationId(tx, scope) : null;
}

/** The MCP servers a member can change: their own and, for an admin, the organization's. */
export function personalOrManagedOrganizationItemIn(scope: Scope, organizationId: string | null) {
  return {
    OR: [availableInSpace(scope), ...(organizationId ? [{ organizationId }] : [])],
  };
}

export async function requireManagedOrganizationId(
  db: Pick<PrismaClient, "space" | "member">,
  scope: Scope,
) {
  const id = await managedOrganizationId(db, scope);
  if (!id) throw new ClientError("FORBIDDEN", "Only organization admins can share items.");
  return id;
}

/**
 * Who owns a server's new secret: the organization for its server, else the member, on the account
 * once the server is available beyond the Space it was added in so every such Space reads it.
 */
export async function serverSecretOwner(
  tx: Pick<Prisma.TransactionClient, "mcpServerSpace">,
  server: { id: string; organizationId: string | null; spaceId: string | null; allSpaces: boolean },
  scope: Scope,
): Promise<{ organizationId: string | null; userId: string | null; spaceId: string | null }> {
  if (server.organizationId)
    return { organizationId: server.organizationId, userId: null, spaceId: null };
  const shared =
    server.allSpaces ||
    server.spaceId !== scope.spaceId ||
    (await tx.mcpServerSpace.count({ where: { serverId: server.id } })) > 0;
  return { organizationId: null, userId: scope.userId, spaceId: shared ? null : scope.spaceId };
}

/** The organization's server at this address, as one URL in any spelling, reachable from this Space. */
export async function organizationServerAt(
  db: Pick<PrismaClient, "mcpServer">,
  scope: Scope,
  endpoint: string,
  exceptId?: string,
): Promise<{ id: string; name: string } | null> {
  const href = (url: string) => (URL.canParse(url) ? new URL(url).href : url);
  const rows = await db.mcpServer.findMany({
    where: {
      ...organizationServerIn(scope),
      endpoint: { not: null },
      ...(exceptId ? { NOT: { id: exceptId } } : {}),
    },
    select: { id: true, name: true, endpoint: true },
  });
  const found = rows.find((row) => row.endpoint && href(row.endpoint) === href(endpoint));
  return found ? { id: found.id, name: found.name } : null;
}
