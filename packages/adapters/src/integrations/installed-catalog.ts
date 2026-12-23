import type { AdapterContext, ConnectorTool } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { allowedCapabilityInstallWhere, availableInSpace } from "@rakazo/db";
import {
  catalogEntries,
  catalogGroupLabel,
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
    context.deferMcpDiscovery &&
    !context.pinnedWatch &&
    installs.some((install) => install.kind === "mcp")
  ) {
    return deferredCatalogTools(
      "installed",
      "installed",
      "API",
      installs.map((install) => catalogGroupLabel(install.name, install.kind, install.id)),
    );
  }
  const tools = await list(installs);
  if (tools.length <= DIRECT_TOOL_LIMIT) return tools;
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
