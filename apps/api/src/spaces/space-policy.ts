import type { Actor, SpacePolicyView, SpaceToolKind } from "@rakazo/contracts";
import { spaceToolKey } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  connectionListIn,
  isSpaceOwner,
  personalOrOrganizationItemIn,
  readSpacePolicy,
} from "@rakazo/db";

type Scope = Pick<Actor, "spaceId" | "userId">;

/** The Space's policy as this member sees it; an owner also gets the tools they could allow. */
export async function spacePolicyView(
  prisma: PrismaClient,
  actor: Scope,
): Promise<SpacePolicyView> {
  const [policy, owner] = await Promise.all([
    readSpacePolicy(prisma, actor.spaceId),
    isSpaceOwner(prisma, actor),
  ]);
  if (!owner) return { ...policy, canEdit: false };
  return {
    ...policy,
    canEdit: true,
    tools: await allowableTools(prisma, actor, policy.allowedTools),
  };
}

/** The owner's connected apps, MCP servers and installed capabilities, then other allowed apps. */
async function allowableTools(prisma: PrismaClient, actor: Scope, allowed: string[] | null) {
  const [connections, servers, installs] = await Promise.all([
    connectionListIn(prisma, actor).then((where) =>
      prisma.connection.findMany({
        where: { ...where, status: "connected" },
        select: { provider: true, displayName: true },
        // An app's first account carries its plain name; later ones are numbered.
        orderBy: { createdAt: "asc" },
      }),
    ),
    // A capability's servers are allowed with it.
    prisma.mcpServer.findMany({
      where: { ...personalOrOrganizationItemIn(actor), installId: null },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
    prisma.capabilityInstall.findMany({
      where: personalOrOrganizationItemIn(actor),
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
  ]);
  const tools = new Map<string, { key: string; kind: SpaceToolKind; name: string }>();
  const add = (kind: SpaceToolKind, id: string, name: string) => {
    const key = spaceToolKey(kind, id);
    if (!tools.has(key)) tools.set(key, { key, kind, name });
  };
  for (const { provider, displayName } of connections) add("app", provider, displayName);
  for (const server of servers) add("mcp", server.id, server.name);
  for (const install of installs) add("capability", install.id, install.name);
  // An allowed app stays listed after its accounts are gone, so it can still be taken off.
  for (const key of allowed ?? []) {
    if (key.startsWith("app:")) add("app", key.slice(4), key.slice(4));
  }
  return [...tools.values()];
}
