import type {
  Actor,
  ModelCatalogEntry,
  SpacePolicySaveInput,
  SpacePolicyView,
  SpaceToolKind,
} from "@rakazo/contracts";
import { canonicalPiProviderId, spaceToolKey } from "@rakazo/contracts";
import { ClientError, installedPluginParts } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { isSpaceOwner, readSpacePolicy, runAsSystem, sharingOrganizationId } from "@rakazo/db";
import { installConfig } from "../integrations/plugin-installs.js";

type Scope = Pick<Actor, "spaceId" | "userId">;

export class ModelNotLockableError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "Choose a model everyone in this Space can use");
    this.name = "ModelNotLockableError";
  }
}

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
    tools: await spaceTools(prisma, actor, policy.allowedTools),
  };
}

/**
 * The policy with a newly locked model checked against the models the deployment runs for any
 * member, so no member's run needs a connection of their own. A model already locked stays.
 */
export async function lockableSpacePolicy<T extends SpacePolicySaveInput>(
  prisma: PrismaClient,
  actor: Scope,
  policy: T,
  catalog: () => Promise<ModelCatalogEntry[]>,
): Promise<T> {
  const { model } = policy;
  // Saving refuses anyone else, so only an owner's choice is worth checking.
  if (!model || !(await isSpaceOwner(prisma, actor))) return policy;
  const current = (await readSpacePolicy(prisma, actor.spaceId)).model;
  if (current?.provider === model.provider && current.modelId === model.modelId) return policy;
  const entry = (await catalog()).find(
    (entry) =>
      entry.managed &&
      !entry.placeholder &&
      entry.provider === canonicalPiProviderId(model.provider) &&
      entry.id === model.modelId,
  );
  if (!entry) throw new ModelNotLockableError();
  return { ...policy, model: { provider: entry.provider, modelId: entry.id } };
}

/** What any member of the Space can use: their own items there, and its organization's. */
async function availableInSpaceWhere(
  prisma: PrismaClient,
  spaceId: string,
  organizationId: string | null,
) {
  const members = await prisma.spaceMember.findMany({
    where: { spaceId },
    select: { userId: true },
  });
  return {
    OR: [
      {
        userId: { in: members.map((member) => member.userId) },
        OR: [{ spaceId }, { allSpaces: true }, { availableIn: { some: { spaceId } } }],
      },
      ...(organizationId ? [{ organizationId }] : []),
    ],
  };
}

/**
 * The policy with only tools its Space can use, so allowing someone else's server or plugin by id
 * never makes its owner answer to this Space when they change it.
 */
export async function spacePolicyOwnTools<T extends SpacePolicySaveInput>(
  prisma: PrismaClient,
  actor: Scope,
  policy: T,
): Promise<T> {
  const ids = (kind: string) =>
    (policy.allowedTools ?? []).flatMap((key) =>
      key.startsWith(`${kind}:`) ? [key.slice(kind.length + 1)] : [],
    );
  if (!ids("mcp").length && !ids("capability").length) return policy;
  const organizationId = await sharingOrganizationId(prisma, actor);
  const usable = await runAsSystem("check the tools a Space policy allows", async () => {
    const inSpace = await availableInSpaceWhere(prisma, actor.spaceId, organizationId);
    const [servers, installs] = await Promise.all([
      prisma.mcpServer.findMany({
        where: { ...inSpace, id: { in: ids("mcp") } },
        select: { id: true },
      }),
      prisma.capabilityInstall.findMany({
        where: { ...inSpace, id: { in: ids("capability") } },
        select: { id: true },
      }),
    ]);
    return new Set([
      ...servers.map((row) => spaceToolKey("mcp", row.id)),
      ...installs.map((row) => spaceToolKey("capability", row.id)),
    ]);
  });
  return {
    ...policy,
    allowedTools:
      policy.allowedTools?.filter((key) => key.startsWith("app:") || usable.has(key)) ?? null,
  };
}

/**
 * Every tool in use in the Space, any member's, then other allowed apps. Other members' apps
 * are read only for their name, so limiting tools starts without dropping one already in use.
 */
async function spaceTools(prisma: PrismaClient, actor: Scope, allowed: string[] | null) {
  const { spaceId } = actor;
  const organizationId = await sharingOrganizationId(prisma, actor);
  const [connections, servers, installs] = await runAsSystem(
    "list the tools in use in a Space for its owner's policy",
    async () => {
      const inSpace = await availableInSpaceWhere(prisma, spaceId, organizationId);
      return Promise.all([
        prisma.connection.findMany({
          where: {
            status: "connected",
            OR: [{ spaceId }, ...(organizationId ? [{ organizationId }] : [])],
          },
          select: { provider: true, displayName: true },
          // An app's first account carries its plain name; later ones are numbered.
          orderBy: { createdAt: "asc" },
        }),
        // A capability's servers are allowed with it.
        prisma.mcpServer.findMany({
          where: { ...inSpace, installId: null },
          select: { id: true, name: true },
          orderBy: { name: "asc" },
        }),
        prisma.capabilityInstall.findMany({
          where: { ...inSpace, kind: { not: "skill" } },
          select: { id: true, name: true, kind: true, config: true },
          orderBy: { name: "asc" },
        }),
      ]);
    },
  );
  const tools = new Map<string, { key: string; kind: SpaceToolKind; name: string }>();
  const add = (kind: SpaceToolKind, id: string, name: string) => {
    const key = spaceToolKey(kind, id);
    if (!tools.has(key)) tools.set(key, { key, kind, name });
  };
  for (const { provider, displayName } of connections) add("app", provider, displayName);
  for (const server of servers) add("mcp", server.id, server.name);
  for (const install of installs) {
    // Skills run whatever the policy says, so only installs that add tools are offered.
    if (
      install.kind === "plugin" &&
      !installedPluginParts(installConfig(install)).includes("connector")
    )
      continue;
    add("capability", install.id, install.name);
  }
  // An allowed app stays listed after its accounts are gone, so it can still be taken off.
  for (const key of allowed ?? []) {
    if (key.startsWith("app:")) add("app", key.slice(4), key.slice(4));
  }
  return [...tools.values()];
}
