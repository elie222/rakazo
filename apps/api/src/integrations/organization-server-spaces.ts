import type { Actor, SpaceAvailability } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  AVAILABILITY_SELECT,
  lockManagedOrganization,
  managedOrganizationId,
  OrganizationAdminRequiredError,
  organizationServerIn,
  runAsSystemInTransaction,
} from "@rakazo/db";

class InvalidServerSpaceError extends ClientError {
  constructor() {
    super("NOT_FOUND", "Space not found");
  }
}

// Management survives removing the current or last Space. Never return credentials or tools here.
export async function organizationServerAccess(prisma: PrismaClient, actor: Actor) {
  return prisma.$transaction(async (tx) => {
    const organizationId = await managedOrganizationId(tx, actor);
    if (!organizationId) return { spaces: [], servers: [] };
    return runAsSystemInTransaction(tx, "list organization server access for admins", async () => {
      const servers = await tx.mcpServer.findMany({
        where: { organizationId },
        select: {
          id: true,
          name: true,
          organizationWide: true,
          organizationSpaces: AVAILABILITY_SELECT,
        },
        orderBy: { name: "asc" },
      });
      const spaces = servers.length
        ? await tx.space.findMany({
            where: { organizationId, deletingAt: null },
            select: { id: true, name: true },
            orderBy: { name: "asc" },
          })
        : [];
      return {
        spaces,
        servers: servers.map(({ id, name, organizationWide, organizationSpaces }) => ({
          id,
          name,
          availability: {
            allSpaces: organizationWide,
            spaceIds: organizationSpaces.map(({ spaceId }) => spaceId),
          },
        })),
      };
    });
  });
}

export async function setOrganizationServerAvailability(
  prisma: PrismaClient,
  actor: Actor,
  input: { id: string } & SpaceAvailability,
): Promise<{ organizationId: string; availability: SpaceAvailability } | null> {
  return prisma.$transaction(async (tx) => {
    const organizationId = await lockManagedOrganization(tx, actor);
    if (!organizationId) {
      const shared = await tx.mcpServer.findFirst({
        where: { id: input.id, ...organizationServerIn(actor) },
        select: { id: true },
      });
      if (shared) throw new OrganizationAdminRequiredError();
      return null;
    }
    return runAsSystemInTransaction(tx, "change organization server access as admin", async () => {
      const where = { id: input.id, organizationId };
      if (!(await tx.mcpServer.findFirst({ where, select: { id: true } }))) return null;
      const spaceIds = input.allSpaces ? [] : [...new Set(input.spaceIds)];
      if (spaceIds.length) {
        const found = await tx.space.count({
          where: { id: { in: spaceIds }, organizationId, deletingAt: null },
        });
        if (found !== spaceIds.length) throw new InvalidServerSpaceError();
      }
      await tx.mcpServer.update({
        where,
        data: {
          organizationWide: input.allSpaces,
          organizationSpaces: {
            deleteMany: {},
            createMany: { data: spaceIds.map((spaceId) => ({ spaceId })) },
          },
        },
      });
      return {
        organizationId,
        availability: {
          allSpaces: input.allSpaces,
          spaceIds: input.allSpaces ? [actor.spaceId] : spaceIds,
        },
      };
    });
  });
}
