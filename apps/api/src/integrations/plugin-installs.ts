import { createHash } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { PluginMcpServerEntry, PluginRepoFetcher } from "@rakazo/adapters";
import {
  buildMcpCredentialBlob,
  isPluginLoadFault,
  MCP_DYNAMIC_REGISTRATION_UNSUPPORTED,
  persistPreparedSecret,
  pluginPreviewDto,
  pluginSourceErrorMessage,
  previewPluginInstall,
} from "@rakazo/adapters";
import type { Actor, CapabilityInstall, PluginPart } from "@rakazo/contracts";
import { spaceToolKey } from "@rakazo/contracts";
import { ClientError, installedPluginParts } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  AVAILABILITY_SELECT,
  allowConnectedTool,
  assertNameFreeWhereAvailable,
  assertOwnsSpacesAllowing,
  assertPersonalToolAllowed,
  assertToolAllowed,
  isUniqueViolation,
  JsonObject,
  lockOwner,
  managedOrganizationId,
  NameTakenError,
  personalOrManagedOrganizationItemIn,
  personalOrOrganizationItemIn,
  readJsonColumn,
  requireManagedOrganizationId,
  runAsSystemInTransaction,
  spaceAvailability,
  withMcpApprovalTransaction,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { assertNotInOrganization } from "./mcp-servers.js";

export type PluginInstallOAuthInspection = {
  oauthClientRequired: boolean;
  authorizationServer: string | null;
};

export type PluginInstallDeps = {
  prisma: PrismaClient;
  secrets: SecretStore;
  fetcher?: PluginRepoFetcher;
  assertEndpoint: (endpoint: string) => Promise<void>;
  inspectOAuth?: (endpoint: string, signal?: AbortSignal) => Promise<PluginInstallOAuthInspection>;
  onOrganizationChange?: (id: string) => Promise<void>;
};

type LoadedPlugin = Awaited<ReturnType<typeof previewPluginInstall>>;
type PreparedServer = {
  server: PluginMcpServerEntry;
  stored: Awaited<ReturnType<SecretStore["put"]>> | null;
  index: number;
  oauth: PluginInstallOAuthInspection;
};

/**
 * The caller named the address, so failing to reach or read it is their answer, not a server
 * error; this returns for the caller to give it. A cancelled request and a fault in our own
 * code are rethrown.
 */
export function rethrowUnlessPluginSourceFailed(error: unknown, signal?: AbortSignal): void {
  if (signal?.aborted || isPluginLoadFault(error)) throw error;
  getLogger().warn("plugin source not loaded", { error });
}

async function loadPlugin(
  deps: PluginInstallDeps,
  source: string,
  digest: string,
  signal?: AbortSignal,
): Promise<LoadedPlugin> {
  let plugin: LoadedPlugin;
  try {
    plugin = await previewPluginInstall({ source, fetcher: deps.fetcher, signal });
  } catch (error) {
    rethrowUnlessPluginSourceFailed(error, signal);
    throw new ClientError(
      "BAD_REQUEST",
      pluginSourceErrorMessage(error, "Could not load a supported plugin from this repository"),
    );
  }
  if (plugin.digest !== digest && plugin.legacyDigest !== digest) {
    throw new ORPCError("CONFLICT", {
      message: "Plugin content changed; preview and confirm again",
    });
  }
  return plugin;
}

/** Parts the plugin actually has, out of the ones asked for. */
function availableParts(plugin: LoadedPlugin, wanted: readonly PluginPart[]): PluginPart[] {
  return wanted.filter((part) =>
    part === "connector" ? plugin.mcpServers.length > 0 : plugin.skills.length > 0,
  );
}

/** Network validation and encryption run before the transaction; written secrets are
 * cleaned up if the transaction never references them. */
function withPreparedServers<T>(
  deps: PluginInstallDeps,
  actor: Actor,
  servers: PluginMcpServerEntry[],
  signal: AbortSignal | undefined,
  commit: (prepared: PreparedServer[]) => Promise<T>,
): Promise<T> {
  const prepared: PreparedServer[] = [];
  async function prepare(index: number): Promise<T> {
    const server = servers[index];
    if (!server) return commit(prepared);
    await deps.assertEndpoint(server.endpoint);
    // A server whose plugin sends its own headers already authenticates without OAuth.
    const oauth =
      deps.inspectOAuth && !Object.keys(server.headers).length
        ? await deps.inspectOAuth(server.endpoint, signal)
        : { oauthClientRequired: false, authorizationServer: null };
    // An inspection settles as "nothing required" even when the request has been cancelled.
    signal?.throwIfAborted();
    const material = buildMcpCredentialBlob({ headers: server.headers });
    const stored = material
      ? await deps.secrets.put(material, {
          operationId: "capabilities.install",
          traceId: "capabilities.install",
          spaceId: actor.spaceId,
          userId: actor.userId,
          signal: signal ?? new AbortController().signal,
        })
      : null;
    prepared.push({ server, stored, index, oauth });
    return persistPreparedSecret(deps.prisma, deps.secrets, stored ?? undefined, () =>
      prepare(index + 1),
    );
  }
  return prepare(0);
}

/** Where an install's skills and connectors live: wherever the install itself is available. */
type InstallPlacement = {
  id: string;
  organizationId: string | null;
  spaceId: string | null;
  userId: string | null;
  allSpaces: boolean;
  availableIn: Array<{ spaceId: string }>;
};

async function assertSkillNamesFree(
  tx: Prisma.TransactionClient,
  actor: Actor,
  plugin: LoadedPlugin,
  install: Pick<InstallPlacement, "spaceId" | "allSpaces" | "availableIn">,
) {
  if (!install.spaceId) return;
  for (const skill of plugin.skills) {
    try {
      await assertNameFreeWhereAvailable(
        tx,
        "skill",
        actor,
        skill.name,
        spaceAvailability(install),
      );
    } catch (error) {
      if (!(error instanceof NameTakenError)) throw error;
      throw new ClientError("CONFLICT", "A plugin skill name is already in use");
    }
  }
}

function extraSpaces(install: InstallPlacement) {
  return install.availableIn
    .map((entry) => entry.spaceId)
    .filter((spaceId) => spaceId !== install.spaceId);
}

// Parts may be added from another space the install is available in, so they are written in
// the install's own space; the caller checked the install is the actor's.
async function addSkills(
  tx: Prisma.TransactionClient,
  install: InstallPlacement,
  plugin: LoadedPlugin,
) {
  await runAsSystemInTransaction(tx, "add a plugin's skills where it is installed", async () => {
    for (const skill of plugin.skills) {
      const row = await tx.agentSkill.create({
        data: {
          spaceId: install.spaceId,
          userId: install.userId,
          allSpaces: install.allSpaces,
          organizationId: install.organizationId,
          ...skill,
          source: "plugin",
          installId: install.id,
        },
      });
      const userId = install.userId;
      if (!userId) continue;
      await tx.agentSkillSpace.createMany({
        data: extraSpaces(install).map((spaceId) => ({
          skillId: row.id,
          spaceId,
          userId,
        })),
      });
    }
  });
}

async function addServers(
  tx: Prisma.TransactionClient,
  actor: Actor,
  install: InstallPlacement,
  plugin: LoadedPlugin,
  prepared: PreparedServer[],
) {
  // Secrets of a connector available beyond one space are the account's, so each space reads them.
  const shared = install.allSpaces || extraSpaces(install).length > 0;
  await runAsSystemInTransaction(tx, "add a plugin's connectors where it is installed", () =>
    addServerRows(tx, actor, install, plugin, prepared, shared),
  );
}

async function addServerRows(
  tx: Prisma.TransactionClient,
  actor: Actor,
  install: InstallPlacement,
  plugin: LoadedPlugin,
  prepared: PreparedServer[],
  shared: boolean,
) {
  if (!prepared.length) return;
  const installId = install.id;
  // An account-wide plugin can gain a connector outside its home organization.
  const inventoryOrganizationId = install.organizationId
    ? null
    : (
        await tx.space.findUniqueOrThrow({
          where: { id: actor.spaceId },
          select: { organizationId: true },
        })
      ).organizationId;
  for (const { server, stored, index, oauth } of prepared) {
    if (install.organizationId) await assertNotInOrganization(tx, actor, server.endpoint);
    if (stored)
      await tx.secret.create({
        data: {
          organizationId: install.organizationId,
          userId: install.userId,
          spaceId: shared ? null : install.spaceId,
          id: stored.id,
          kind: "mcp",
          ciphertext: stored.ciphertext,
        },
      });
    // Stable, bounded and collision-resistant; no slug allocation loops.
    const suffix = createHash("sha256").update(`${installId}:${index}`).digest("hex").slice(0, 12);
    const row = await tx.mcpServer.create({
      data: {
        spaceId: install.spaceId,
        userId: install.userId,
        allSpaces: install.allSpaces,
        installId,
        inventoryOrganizationId,
        organizationId: install.organizationId,
        ...(install.organizationId ? { allBots: true } : {}),
        slug: `${plugin.name.slice(0, 48)}-${suffix}`,
        name: `${plugin.name}: ${server.name}`.slice(0, 120),
        description: `Installed from plugin ${plugin.name}`,
        transport: server.transport,
        endpoint: server.endpoint,
        args: [],
        env: {},
        headers: Object.fromEntries(Object.keys(server.headers).map((key) => [key, true])),
        secretId: stored?.id,
        enabled: true,
        ...(oauth.oauthClientRequired
          ? {
              healthStatus: "error",
              healthMessage: MCP_DYNAMIC_REGISTRATION_UNSUPPORTED,
              healthCheckedAt: new Date(),
            }
          : {}),
      },
    });
    const userId = install.userId;
    if (!userId) continue;
    await tx.mcpServerSpace.createMany({
      data: extraSpaces(install).map((spaceId) => ({
        serverId: row.id,
        spaceId,
        userId,
      })),
    });
  }
}

/** Before the Space policy's lock, the order an organization's MCP server create or move takes them. */
function lockOrganizationEndpoints(
  tx: Prisma.TransactionClient,
  organizationId: string | null | undefined,
  servers: unknown[],
) {
  return organizationId && servers.length
    ? lockOwner(tx, organizationId, "mcp-endpoints")
    : undefined;
}

export function lockPluginInstalls(
  tx: Prisma.TransactionClient,
  actor: Actor,
  organizationId?: string | null,
) {
  // Serialize installs for this actor, including same-source duplicates. A
  // transaction-scoped advisory lock avoids an extra global uniqueness policy
  // on capability_installs (other kinds deliberately allow multiple sources).
  return lockOwner(tx, organizationId ?? actor.userId, "plugin");
}

/**
 * An install's stored settings. To show them, a row that holds no object reads as none (with a
 * warning). A change is planned from them and written back over them, so `"reject"` fails it.
 */
export function installConfig(
  install: { id: string; config: unknown },
  onMismatch: "reject" | { fallback: Record<string, never> } = { fallback: {} },
): Record<string, unknown> {
  return readJsonColumn(
    JsonObject,
    install.config,
    { table: "capability_installs", column: "config", id: install.id },
    onMismatch,
  );
}

function enrichedPluginPreview(plugin: LoadedPlugin, prepared: PreparedServer[]) {
  const dto = pluginPreviewDto(plugin);
  if (!prepared.length) return dto;
  const byIndex = new Map(prepared.map((item) => [item.index, item.oauth]));
  return {
    ...dto,
    mcpServers: dto.mcpServers.map((server, index) => {
      const oauth = byIndex.get(index);
      return {
        ...server,
        ...(oauth?.oauthClientRequired ? { oauthClientRequired: true } : {}),
        ...(oauth?.authorizationServer
          ? { oauthAuthorizationServer: oauth.authorizationServer }
          : {}),
      };
    }),
  };
}

function installDto(row: {
  id: string;
  spaceId: string | null;
  organizationId?: string | null;
  allSpaces: boolean;
  availableIn?: Array<{ spaceId: string }>;
  name: string;
  source: string;
  version: string | null;
  digest: string | null;
  config: unknown;
  createdAt: Date;
}): CapabilityInstall {
  return {
    id: row.id,
    kind: "plugin",
    name: row.name,
    source: row.source,
    version: row.version,
    digest: row.digest,
    secretConfigured: false,
    config: installConfig(row),
    ...(row.organizationId
      ? { organization: true, manageable: true }
      : { availability: spaceAvailability(row) }),
    createdAt: row.createdAt.toISOString(),
  };
}

async function requirePluginPartsAllowed(
  db: Pick<PrismaClient, "space">,
  actor: Actor,
  organizationId: string | null,
  parts: readonly PluginPart[],
) {
  if (organizationId) return;
  await assertPersonalToolAllowed(
    db,
    actor.spaceId,
    parts.includes("connector") ? "plugin" : "pluginSkills",
  );
}

export async function installPlugin(
  deps: PluginInstallDeps,
  actor: Actor,
  input: {
    source: string;
    name: string;
    config: Record<string, unknown>;
    credential?: string;
    pluginDigest?: string;
    pluginParts?: PluginPart[];
    organization?: boolean;
  },
  signal?: AbortSignal,
): Promise<CapabilityInstall> {
  if (input.credential || Object.keys(input.config).length) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Plugin credentials must be configured per MCP server after installation",
    });
  }
  if (!input.pluginDigest) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Preview and confirm the plugin before installing",
    });
  }
  const organizationId = input.organization
    ? await requireManagedOrganizationId(deps.prisma, actor)
    : null;
  const plugin = await loadPlugin(deps, input.source, input.pluginDigest, signal);
  return persistPlugin(deps, actor, plugin, input, organizationId, signal);
}

export async function persistPlugin(
  deps: PluginInstallDeps,
  actor: Actor,
  plugin: LoadedPlugin,
  input: { name: string; pluginParts?: PluginPart[] },
  organizationId: string | null,
  signal?: AbortSignal,
): Promise<CapabilityInstall> {
  const parts = availableParts(plugin, input.pluginParts ?? ["connector", "skills"]);
  if (!parts.length) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Plugin has no supported skills or MCP servers",
    });
  }
  const servers = parts.includes("connector") ? plugin.mcpServers : [];
  await requirePluginPartsAllowed(deps.prisma, actor, organizationId, parts);
  if (servers.length) await assertToolAllowed(deps.prisma, actor);
  return withPreparedServers(deps, actor, servers, signal, async (prepared) => {
    const source = plugin.source.gitUrl + (plugin.source.subdir ? `#${plugin.source.subdir}` : "");
    const scope = organizationId
      ? { organizationId, spaceId: null, userId: null }
      : { spaceId: actor.spaceId, userId: actor.userId };
    try {
      const row = await deps.prisma.$transaction(
        async (tx) => {
          await lockPluginInstalls(tx, actor, organizationId);
          await requirePluginPartsAllowed(tx, actor, organizationId, parts);
          await lockOrganizationEndpoints(tx, organizationId, servers);
          if (
            organizationId &&
            (await requireManagedOrganizationId(tx, actor)) !== organizationId
          ) {
            throw new ClientError("FORBIDDEN", "Organization access changed.");
          }
          // One install per plugin and account, since it is available in all the user's spaces.
          const installed = await runAsSystemInTransaction(
            tx,
            "owner's plugin installs across their spaces",
            () =>
              tx.capabilityInstall.findFirst({
                where: {
                  ...(organizationId ? { organizationId } : { userId: actor.userId }),
                  kind: "plugin",
                  source,
                },
              }),
          );
          if (installed) {
            throw new ORPCError("CONFLICT", { message: "This plugin is already installed" });
          }
          const everywhere = {
            spaceId: scope.spaceId,
            allSpaces: !organizationId,
            availableIn: [],
          };
          if (parts.includes("skills")) await assertSkillNamesFree(tx, actor, plugin, everywhere);
          const install = await tx.capabilityInstall.create({
            data: {
              ...scope,
              allSpaces: !organizationId,
              kind: "plugin",
              name: input.name.trim() || plugin.name,
              source,
              version: plugin.resolvedSha,
              digest: plugin.digest,
              config: {
                ...enrichedPluginPreview(plugin, prepared),
                requestedRef: plugin.source.ref ?? null,
                subdir: plugin.source.subdir ?? null,
                parts,
              } as Prisma.InputJsonValue,
            },
          });
          if (servers.length)
            await allowConnectedTool(tx, actor, [spaceToolKey("capability", install.id)]);
          const placed = { ...install, availableIn: [] };
          if (parts.includes("skills")) await addSkills(tx, placed, plugin);
          await addServers(tx, actor, placed, plugin, prepared);
          return placed;
        },
        { timeout: 60_000 },
      );
      if (row.organizationId) await deps.onOrganizationChange?.(row.organizationId);
      return installDto(row);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ClientError("CONFLICT", "Plugin or skill is already installed");
      }
      throw error;
    }
  });
}

/** The pinned commit an install was made from, so a later part comes from the same content. */
function pinnedSource(install: { source: string; version: string | null }): string {
  const [repo, subdir] = install.source.split("#");
  return `${repo}@${install.version}${subdir ? `#${subdir}` : ""}`;
}

/**
 * Adds or removes a plugin's connector or skills. Added parts are read again at the
 * install's pinned commit and must match its digest. Returns null when no part is left,
 * in which case the caller removes the install.
 */
export async function setPluginParts(
  deps: PluginInstallDeps & {
    removeServers: (
      tx: Prisma.TransactionClient,
      servers: { id: string; secretId: string | null; organizationId: string | null }[],
    ) => Promise<unknown>;
  },
  actor: Actor,
  input: { id: string; parts: PluginPart[] },
  signal?: AbortSignal,
): Promise<CapabilityInstall | null> {
  const existing = await deps.prisma.capabilityInstall.findFirst({
    where: {
      ...personalOrOrganizationItemIn(actor),
      id: input.id,
      kind: "plugin",
    },
  });
  if (
    !existing?.version ||
    !existing.digest ||
    (existing.organizationId &&
      existing.organizationId !== (await managedOrganizationId(deps.prisma, actor)))
  )
    throw new ORPCError("NOT_FOUND", { message: "Plugin is not installed" });
  if (!input.parts.length) return null;
  const current = installedPluginParts(installConfig(existing, "reject"));
  const adding = input.parts.filter((part) => !current.includes(part));
  const removing = current.filter((part) => !input.parts.includes(part));
  // Keep removal available when a policy has changed.
  if (adding.length)
    await requirePluginPartsAllowed(deps.prisma, actor, existing.organizationId, adding);
  const plugin = adding.length
    ? await loadPlugin(deps, pinnedSource(existing), existing.digest, signal)
    : null;
  const added = plugin ? availableParts(plugin, adding) : [];
  const parts = [...current.filter((part) => !removing.includes(part)), ...added];
  if (!parts.length) return null;
  const servers = plugin && added.includes("connector") ? plugin.mcpServers : [];
  return withPreparedServers(deps, actor, servers, signal, async (prepared) => {
    try {
      const save = async (tx: Prisma.TransactionClient) => {
        await lockPluginInstalls(tx, actor, existing.organizationId);
        if (adding.length)
          await requirePluginPartsAllowed(tx, actor, existing.organizationId, added);
        await lockOrganizationEndpoints(tx, existing.organizationId, servers);
        const managedId = existing.organizationId
          ? await requireManagedOrganizationId(tx, actor)
          : null;
        const install = await tx.capabilityInstall.findFirst({
          where: { ...personalOrManagedOrganizationItemIn(actor, managedId), id: existing.id },
          include: { availableIn: AVAILABILITY_SELECT },
        });
        if (!install) throw new ORPCError("NOT_FOUND", { message: "Plugin is not installed" });
        // A Space that allows the plugin allows its servers, so new ones need each such owner.
        if (servers.length) {
          const key = spaceToolKey("capability", install.id);
          // The Space's policy lock comes before the tool's, the order a policy save takes them.
          await allowConnectedTool(tx, actor, [key]);
          await assertOwnsSpacesAllowing(tx, actor.userId, [key]);
        }
        const owned = { installId: install.id };
        // The plan above was made from an unlocked read; another change since then invalidates it.
        const config = installConfig(install, "reject");
        const locked = installedPluginParts(config);
        if (locked.length !== current.length || locked.some((part) => !current.includes(part)))
          throw new ORPCError("CONFLICT", { message: "Plugin changed. Reload and try again" });
        const skillsToAdd = added.includes("skills") ? plugin : null;
        if (skillsToAdd) await assertSkillNamesFree(tx, actor, skillsToAdd, install);
        if (removing.includes("connector")) {
          const rows = await tx.mcpServer.findMany({
            where: owned,
            select: { id: true, secretId: true, organizationId: true },
          });
          await deps.removeServers(tx, rows);
        }
        if (removing.includes("skills")) await tx.agentSkill.deleteMany({ where: owned });
        if (skillsToAdd) await addSkills(tx, install, skillsToAdd);
        if (plugin) await addServers(tx, actor, install, plugin, prepared);
        const updated = await tx.capabilityInstall.update({
          where: { id: install.id },
          data: {
            config: {
              ...config,
              // Re-read at the pinned commit, so the saved preview matches what is installed now;
              // servers this change does not add keep the sign-in hints saved with them.
              ...(plugin
                ? {
                    ...enrichedPluginPreview(plugin, prepared),
                    ...(!prepared.length && config.mcpServers
                      ? { mcpServers: config.mcpServers }
                      : {}),
                  }
                : {}),
              parts,
            } as Prisma.InputJsonValue,
          },
        });
        return { ...updated, availableIn: install.availableIn };
      };
      const row = await withMcpApprovalTransaction(deps.prisma, save, { timeout: 60_000 });
      if (row.organizationId) await deps.onOrganizationChange?.(row.organizationId);
      return installDto(row);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ClientError("CONFLICT", "A plugin skill name is already in use");
      }
      throw error;
    }
  });
}
