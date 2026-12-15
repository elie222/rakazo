import type { PrismaClient } from "@rakazo/db";
import { allowedCapabilityInstallWhere, availableInSpace } from "@rakazo/db";
import { uniquifyInstalledToolName } from "../tools/lazy-tool-catalog.js";
import { GraphqlConfigSchema } from "./graphql-connectors.js";
import { ApiConfigSchema } from "./installed-connectors.js";

/** A policy can hide a saved watch's tool. Check only local metadata, never a blocked endpoint. */
export async function isBlockedApiTool(
  prisma: PrismaClient,
  scope: { spaceId: string; userId: string },
  tool: string,
): Promise<boolean> {
  const allowed = await allowedCapabilityInstallWhere(prisma, scope.spaceId);
  if (!Object.keys(allowed).length) return false;
  const blocked = await prisma.capabilityInstall.findMany({
    where: {
      ...availableInSpace(scope),
      kind: { in: ["api", "graphql"] },
      NOT: { AND: [allowed] },
    },
    select: { id: true, kind: true, config: true },
  });
  return blocked.some((install) => {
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
}
