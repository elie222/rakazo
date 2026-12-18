import { ORPCError } from "@orpc/server";
import type { Actor, SpaceAvailability } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  lockManagedOrganization,
  OrganizationAdminRequiredError,
  organizationServerIn,
  runAsSystemInTransaction,
} from "@rakazo/db";

/**
 * Limit an organization's MCP server to chosen Spaces of the organization, or reach every one of
 * them again. Only its owner and admins may. Null when the id is not an organization's server
 * this member reaches here, so the caller treats it as one of their own.
 */
export async function setOrganizationServerAvailability(
  prisma: PrismaClient,
  actor: Actor,
  input: { id: string } & SpaceAvailability,
): Promise<{ organizationId: string; availability: SpaceAvailability } | null> {
  return prisma.$transaction(async (tx) => {
    const server = await tx.mcpServer.findFirst({
      where: { id: input.id, ...organizationServerIn(actor) },
      select: { id: true, organizationId: true },
    });
    if (!server?.organizationId) return null;
    const organizationId = server.organizationId;
    if ((await lockManagedOrganization(tx, actor)) !== organizationId)
      throw new OrganizationAdminRequiredError();
    const spaceIds = [...new Set(input.spaceIds)];
    if (!input.allSpaces) {
      const found = await tx.space.count({
        where: { id: { in: spaceIds }, organizationId, deletingAt: null },
      });
      if (found !== spaceIds.length) throw new ORPCError("NOT_FOUND");
    }
    // Leaving out the Space it is changed from hides the server there, past the member's own reach.
    await runAsSystemInTransaction(
      tx,
      "limit an organization's MCP server to chosen Spaces",
      async () => {
        await tx.organizationMcpServerSpace.deleteMany({ where: { serverId: server.id } });
        if (!input.allSpaces)
          await tx.organizationMcpServerSpace.createMany({
            data: spaceIds.map((spaceId) => ({ serverId: server.id, spaceId, organizationId })),
          });
        await tx.mcpServer.update({
          where: { id: server.id },
          data: { inChosenSpaces: !input.allSpaces },
        });
      },
    );
    return {
      organizationId,
      availability: input.allSpaces
        ? { allSpaces: true, spaceIds: [actor.spaceId] }
        : { allSpaces: false, spaceIds },
    };
  });
}
