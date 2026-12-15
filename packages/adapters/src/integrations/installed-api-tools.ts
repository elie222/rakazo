import type { PrismaClient } from "@rakazo/db";
import { allowedCapabilityInstallWhere, availableInSpace } from "@rakazo/db";
import { uniquifyInstalledToolName } from "../tools/lazy-tool-catalog.js";
import { GraphqlConfigSchema } from "./graphql-connectors.js";
import { ApiConfigSchema } from "./installed-connectors.js";

/** A policy can hide a saved watch's tool. Check only local metadata, never a blocked endpoint. */
export async function installedWatchPolicy(
  prisma: PrismaClient,
  scope: { spaceId: string; userId: string },
  tool: string,
  installId?: string,
): Promise<"blocked" | "unknown" | undefined> {
  const allowed = await allowedCapabilityInstallWhere(prisma, scope.spaceId);
  if (!Object.keys(allowed).length) return undefined;
  const blocked = await prisma.capabilityInstall.findMany({
    where: {
      ...availableInSpace(scope),
      kind: { in: ["api", "graphql", "mcp"] },
      NOT: { AND: [allowed] },
    },
    select: { id: true, kind: true, config: true },
  });
  if (installId) return blocked.some((install) => install.id === installId) ? "blocked" : undefined;
  const matches = blocked.some((install) => {
    if (install.kind === "mcp") return tool.startsWith(uniquifyInstalledToolName(install.id, ""));
    const schema = install.kind === "api" ? ApiConfigSchema : GraphqlConfigSchema;
    const config = schema.safeParse(install.config);
    return (
      config.success &&
      config.data.operations.some((operation) => {
        const name = operation.name ?? operation.id;
        return name === tool || uniquifyInstalledToolName(install.id, name) === tool;
      })
    );
  });
  if (matches) return "blocked";
  // Presets discover their actions remotely. An unqualified name on a legacy watch
  // can only be treated as a possible match if no visible tool resolves it.
  if (
    !tool.startsWith("installed__") &&
    !tool.startsWith("mcp__") &&
    blocked.some((install) => install.kind === "mcp")
  )
    return "unknown";
  return undefined;
}
