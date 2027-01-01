import type { AdapterContext, ConnectorTool } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { allowedCapabilityInstallWhere, availableInSpace } from "@rakazo/db";
import {
  catalogEntries,
  DIRECT_TOOL_LIMIT,
  deferredCatalogTools,
  lazyCatalogTools,
} from "../tools/lazy-tool-catalog.js";

export async function discoverInstalledTools(
  prisma: PrismaClient,
  context: AdapterContext,
  list: (installs: Awaited<ReturnType<typeof authorizedInstalls>>) => Promise<ConnectorTool[]>,
) {
  const installs = await authorizedInstalls(prisma, context);
  if (
    context.mcpDiscovery &&
    !context.pinnedWatch &&
    installs.some((install) => install.kind === "mcp")
  ) {
    return deferredCatalogTools(
      "installed",
      "installed",
      "API",
      context.mcpDiscovery === "resume" ? await list(installs) : undefined,
    );
  }
  const tools = await list(installs);
  // Only a chat shows the list to a model. Pages and routine triggers look for a tool by name.
  if (!context.mcpDiscovery || tools.length <= DIRECT_TOOL_LIMIT) return tools;
  return lazyCatalogTools("installed", "installed", "API", catalogEntries(tools));
}

export async function authorizedInstalls(prisma: PrismaClient, context: AdapterContext) {
  return prisma.capabilityInstall.findMany({
    where: {
      ...availableInSpace(context),
      kind: { in: ["mcp", "api", "graphql"] },
      AND: [await allowedCapabilityInstallWhere(prisma, context.spaceId)],
    },
    orderBy: { createdAt: "asc" },
  });
}
