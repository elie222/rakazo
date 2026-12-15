import type { PrismaClient } from "@rakazo/db";
import { allowedCapabilityInstallWhere, availableInSpace } from "@rakazo/db";
import { uniquifyInstalledToolName } from "../tools/lazy-tool-catalog.js";
import { GraphqlConfigSchema } from "./graphql-connectors.js";
import { ApiConfigSchema } from "./installed-connectors.js";

/** A policy can hide a saved watch's tool. Check only local metadata, never a blocked endpoint. */
export async function installedWatchName(
  prisma: PrismaClient,
  scope: { spaceId: string; userId: string },
  tool: string,
  installId?: string,
): Promise<string | null> {
  // The qualified alias resolves even if the tool is now in the lazy catalog.
  const name =
    installId && !tool.startsWith("installed__")
      ? uniquifyInstalledToolName(installId, tool)
      : tool;
  const allowed = await allowedCapabilityInstallWhere(prisma, scope.spaceId);
  if (!Object.keys(allowed).length) return name;
  const blocked = await prisma.capabilityInstall.findMany({
    where: {
      ...availableInSpace(scope),
      kind: { in: ["api", "graphql", "mcp"] },
      NOT: { AND: [allowed] },
    },
    select: { id: true, kind: true, config: true },
  });
  if (installId) return blocked.some((install) => install.id === installId) ? null : name;
  const matches = blocked.some((install) => {
    // A hidden preset has no local action catalog. A bare name may be its action
    // even if another provider now advertises the same name.
    if (install.kind === "mcp")
      return (
        tool.startsWith(uniquifyInstalledToolName(install.id, "")) ||
        (!tool.startsWith("installed__") && !tool.startsWith("mcp__"))
      );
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
  return matches ? null : name;
}
