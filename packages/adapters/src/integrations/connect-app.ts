import type {
  AdapterContext,
  ConnectorCatalogItem,
  ManagedConnectorProvider,
} from "@rakazo/adapter-kit";
import type { McpSourcePreset } from "@rakazo/contracts";
import { spaceToolKey } from "@rakazo/contracts";
import {
  appConnectCard,
  MCP_PRESET_CONNECTOR_ID,
  matchAppCatalog,
  matchesAppConnection,
  mcpPresetCatalogItem,
  mcpPresetClientRequirement,
  normalizeMcpEndpoint,
  presetsOutsideCatalog,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  allowedCapabilityInstallWhere,
  appendEventInTransaction,
  assertToolAllowed,
  createThreadMessageInTransaction,
  mcpServerIn,
  organizationMcpServerWhere,
  organizationPolicyForSpace,
  personalOrOrganizationItemIn,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  ToolNotAllowedError,
  usableMcpServerIn,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { McpOAuthBroker } from "../mcp/oauth/mcp-oauth.js";
import { loadOrganizationReconnectCheck } from "./connection-context.js";
import { DEFAULT_CONNECTOR_ID } from "./connector-registry.js";

type PresetDb = Pick<PrismaClient, "capabilityInstall" | "mcpServer" | "space" | "spacePolicy">;

const RECENT_MESSAGES = 50;

function presetKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function installPresetId(config: unknown): string | null {
  if (!config || typeof config !== "object" || Array.isArray(config)) return null;
  const preset = (config as { preset?: unknown }).preset;
  return typeof preset === "string" && preset.trim() ? preset.trim().toLowerCase() : null;
}

/**
 * Built-in MCP presets as catalog entries, marked connected when the user (or their organization)
 * already has a matching install or MCP server with a saved credential (any saved one for a preset
 * that needs no credential). Fixed-URL presets match by endpoint; editable-URL presets match by
 * default endpoint, saved preset id, or server name/slug.
 */
export async function mcpPresetCatalogItems(
  prisma: PresetDb,
  scope: { spaceId: string; userId: string },
  presets: readonly McpSourcePreset[],
  oauth?: Pick<McpOAuthBroker, "statusFor">,
): Promise<ConnectorCatalogItem[]> {
  if (presets.length === 0) return [];
  const [installsAllowed, serversAllowed, policy] = await Promise.all([
    allowedCapabilityInstallWhere(prisma, scope.spaceId),
    usableMcpServerIn(prisma, scope),
    organizationPolicyForSpace(prisma, scope.spaceId),
  ]);
  const [installs, servers] = await Promise.all([
    prisma.capabilityInstall.findMany({
      where: { ...personalOrOrganizationItemIn(scope), kind: "mcp", AND: [installsAllowed] },
      select: { source: true, secretId: true, config: true },
    }),
    prisma.mcpServer.findMany({
      where: { ...serversAllowed, endpoint: { not: null } },
      select: { id: true, endpoint: true, secretId: true, name: true, slug: true },
    }),
  ]);
  // Disconnect leaves a generation marker in the secret store. Direct sign-ins need a grant.
  const direct = new Set(
    presets
      .filter((preset) => preset.directSignIn)
      .map((preset) => normalizeMcpEndpoint(preset.url)),
  );
  const signedIn = new Set<string | null>();
  if (oauth && direct.size)
    await Promise.all(
      servers.map(async (server) => {
        const url = normalizeMcpEndpoint(server.endpoint);
        if (
          server.secretId &&
          direct.has(url) &&
          (await oauth.statusFor(server, scope)) === "connected"
        )
          signedIn.add(url);
      }),
    );
  const saved = [
    ...installs.map((row) => ({
      url: normalizeMcpEndpoint(row.source),
      secretId: row.secretId,
      presetId: installPresetId(row.config),
      nameKey: null as string | null,
      slugKey: null as string | null,
    })),
    ...servers.map((row) => ({
      url: normalizeMcpEndpoint(row.endpoint),
      secretId: row.secretId,
      presetId: null as string | null,
      nameKey: row.name ? presetKey(row.name) : null,
      slugKey: row.slug ? presetKey(row.slug) : null,
    })),
  ];
  const eligibleRows = (noAuth: boolean) =>
    noAuth ? saved : saved.filter((row) => Boolean(row.secretId));
  return presets.flatMap((preset) => {
    const rows = eligibleRows(Boolean(preset.noAuth));
    const fixedUrl = normalizeMcpEndpoint(preset.url);
    let connected: boolean;
    if (fixedUrl !== null) {
      connected = preset.directSignIn
        ? signedIn.has(fixedUrl)
        : rows.some((row) => row.url === fixedUrl);
    } else {
      const defaultUrl = normalizeMcpEndpoint(preset.defaultUrl);
      const id = preset.id.toLowerCase();
      const idKey = presetKey(preset.id);
      const nameKey = presetKey(preset.name);
      connected = rows.some(
        (row) =>
          (defaultUrl !== null && row.url === defaultUrl) ||
          row.presetId === id ||
          row.nameKey === nameKey ||
          row.slugKey === idKey,
      );
    }
    return connected || policy.allowPersonalMcp ? [mcpPresetCatalogItem(preset, connected)] : [];
  });
}

/** Append preset entries not already offered by a managed connector catalog. */
export function appendPresetsOutsideCatalog(
  managed: readonly ConnectorCatalogItem[],
  presets: readonly ConnectorCatalogItem[],
): ConnectorCatalogItem[] {
  if (presets.length === 0) return [...managed];
  return [
    ...managed,
    ...presetsOutsideCatalog(
      presets.map((entry) => ({ ...entry, id: entry.slug })),
      managed,
    ),
  ];
}

export async function isMcpPresetConnected(
  prisma: PresetDb,
  scope: { spaceId: string; userId: string },
  preset: McpSourcePreset,
  oauth?: Pick<McpOAuthBroker, "statusFor">,
): Promise<boolean> {
  const items = await mcpPresetCatalogItems(prisma, scope, [preset], oauth);
  return items[0]?.connected === true;
}

/** Catalog data is the only source of card content; serialize dedupe with the message write. */
export async function connectApp(
  deps: {
    prisma: PrismaClient;
    events: ThreadEvents;
    mcpOAuth?: Pick<McpOAuthBroker, "statusFor">;
    hasDefaultMcpOAuthClient?: (endpoint: string) => Promise<boolean>;
  },
  providers: ManagedConnectorProvider[],
  context: AdapterContext,
  target: { id: string; spaceId: string; threadId: string; botId: string },
  app: unknown,
  effectId: string,
  presets: readonly McpSourcePreset[] = [],
) {
  if (typeof app !== "string" || !app.trim() || app.length > 100) {
    return { error: "Provide an app name or slug of at most 100 characters." };
  }
  const managedCatalog = (
    await Promise.all(
      providers.map(async (provider) => {
        try {
          const query = await provider.catalog(context, app.trim());
          // A provider's text search may not recognize a featured alias such as gcal.
          const entries = matchAppCatalog(query, app) ? query : await provider.catalog(context);
          return entries
            .filter((entry) => entry.connectorId === provider.describe().id)
            .map((entry) => {
              const shared = context.connectedConnections?.some(
                (connection) =>
                  connection.organizationId &&
                  connection.connectorId === entry.connectorId &&
                  connection.externalId.toLowerCase() === entry.slug.toLowerCase(),
              );
              return shared ? { ...entry, connected: true } : entry;
            });
        } catch {
          return [];
        }
      }),
    )
  ).flat();
  const presetCatalog = presets.length
    ? await mcpPresetCatalogItems(deps.prisma, context, presets, deps.mcpOAuth)
    : [];
  const catalog = appendPresetsOutsideCatalog(managedCatalog, presetCatalog);
  // An app connected through any provider counts, even if another provider lists it first.
  const entry =
    matchAppCatalog(
      catalog.filter((item) => item.connected),
      app,
    ) ?? matchAppCatalog(catalog, app);
  if (!entry) return { error: "No such app is available in the connector catalog." };
  try {
    await assertToolAllowed(deps.prisma, context, [spaceToolKey("app", entry.slug)]);
  } catch (error) {
    if (error instanceof ToolNotAllowedError) return { error: error.message };
    throw error;
  }
  const provider = providers.find((provider) => provider.describe().id === entry.connectorId);
  const matching = context.connectedConnections?.filter(
    (row) =>
      row.connectorId === entry.connectorId &&
      row.externalId.toLowerCase() === entry.slug.toLowerCase(),
  );
  const sharedAccounts = matching?.filter((row) => row.organizationId) ?? [];
  const shared = sharedAccounts[0];
  const orgOnly = shared && !matching?.some((row) => !row.organizationId);
  const checkShared =
    orgOnly && provider
      ? await bestEffort(
          "check organization app sign-in",
          loadOrganizationReconnectCheck(provider, {
            ...context,
            organizationId: shared.organizationId,
          }),
        )
      : undefined;
  const reconnect = orgOnly
    ? checkShared &&
      sharedAccounts.every((row) =>
        checkShared({ provider: entry.slug, providerRef: row.providerRef ?? null }),
      )
    : entry.connected && ((await provider?.needsReconnect?.(context, entry.slug)) ?? false);
  const preset =
    entry.connectorId === MCP_PRESET_CONNECTOR_ID
      ? presets.find((candidate) => candidate.id.toLowerCase() === entry.slug.toLowerCase())
      : undefined;
  const oauthEndpoint = preset?.signIn && !preset.deviceFlow && preset.url;
  if (entry.connected && !reconnect && (orgOnly || (!provider && !oauthEndpoint)))
    return { status: "connected", accessVerified: false };

  // A saved OAuth client alone can mark a preset connected, even before sign-in succeeds.
  const primary = oauthEndpoint
    ? (
        await deps.prisma.mcpServer.findMany({
          where: {
            ...mcpServerIn(context),
            ...(preset?.directSignIn
              ? { AND: [organizationMcpServerWhere(context.spaceId)] }
              : { userId: context.userId, organizationId: null }),
            enabled: true,
            accountOfId: null,
            endpoint: { not: null },
            transport: { not: "stdio" },
          },
          select: {
            id: true,
            endpoint: true,
            spaceId: true,
            installId: true,
            organizationId: true,
            secretId: true,
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        })
      ).find(
        (server) => normalizeMcpEndpoint(server.endpoint) === normalizeMcpEndpoint(oauthEndpoint),
      )
    : undefined;
  const parent = primary?.organizationId ? undefined : primary;
  const block = {
    ...appConnectCard({ ...entry, connected: false }),
    ...(oauthEndpoint ? { requestedByUserId: context.userId } : {}),
    ...(orgOnly && reconnect ? { organizationConnectionId: shared.id } : {}),
    ...(parent
      ? parent.spaceId === context.spaceId && !parent.installId
        ? { accountParentId: parent.id }
        : { accountServerId: parent.id }
      : {}),
  };
  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM threads WHERE id = ${target.threadId} FOR UPDATE`;
    const nonce = `connect-app:${effectId}`;
    const replayed = await tx.message.findFirst({
      where: { threadId: target.threadId, clientNonce: nonce },
      select: { id: true, blocks: true },
    });
    // A later request needs a card tied to its own run, even when the app is the same.
    const recent = replayed
      ? [replayed]
      : await tx.message.findMany({
          where: {
            threadId: target.threadId,
            runId: target.id,
            clientNonce: { startsWith: "connect-app:" },
          },
          select: { id: true, blocks: true },
          orderBy: { createdAt: "desc" },
          take: RECENT_MESSAGES,
        });
    for (const message of recent) {
      for (const candidate of storedMessageBlocks(message)) {
        if (
          matchesAppConnection(candidate, entry.connectorId, entry.slug, DEFAULT_CONNECTOR_ID) &&
          candidate.organizationConnectionId === block.organizationConnectionId
        )
          return candidate.status;
      }
    }
    if (replayed) return "pending" as const;
    const message = await createThreadMessageInTransaction(tx, {
      threadId: target.threadId,
      botId: target.botId,
      runId: target.id,
      role: "bot",
      blocks: [block],
      clientNonce: nonce,
    });
    const event = await appendEventInTransaction(tx, {
      spaceId: target.spaceId,
      threadId: target.threadId,
      botId: target.botId,
      runId: target.id,
      type: "thread.message.created",
      payload: { messageId: message.id, role: "bot", blocks: [block] },
    });
    return event;
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (committed === "connected") return { status: "connected", accessVerified: false };
  if (committed !== "pending")
    await deps.events.notify(
      target.threadId,
      committed.seq,
      committed.firstResponse ? target.id : undefined,
    );
  const shown =
    committed !== "pending" ? "Connection card shown." : "Connection card already shown.";
  if (reconnect) {
    return {
      status: "pending",
      message: `${shown} The saved connection gives this app no tools, so the user must reconnect it. Wait for them to do so.`,
    };
  }
  // A saved secret may already contain a client. Let sign-in discover whether setup is needed.
  const presetUrl = parent?.secretId ? undefined : preset?.url;
  const requirement = mcpPresetClientRequirement(presetUrl);
  const hasDefaultClient =
    presetUrl && requirement && deps.hasDefaultMcpOAuthClient
      ? ((await bestEffort(
          "check default MCP OAuth client",
          deps.hasDefaultMcpOAuthClient(presetUrl),
        )) ?? false)
      : false;
  if (requirement && !hasDefaultClient) {
    if (!requirement.requiresClientSecret)
      return {
        status: "pending",
        message: `${shown} The user needs an OAuth client ID only. Connect opens setup with the redirect URI and provider guide. Wait for the user to finish setup.`,
      };
    const hasComposio = presets.some((candidate) => candidate.id === "composio");
    return {
      status: "pending",
      message: hasComposio
        ? `${shown} Connecting directly requires an OAuth client ID and secret (clicking Connect on the card opens an inline setup form with the redirect URI and setup links). Alternatively, the user can connect Composio for 1-click sign-in without creating an OAuth app — mention both options and wait for them.`
        : `${shown} Connecting requires an OAuth client ID and secret (clicking Connect on the card opens an inline setup form with the redirect URI and setup links). Wait for the user to finish setup.`,
    };
  }
  return {
    status: "pending",
    message: `${shown} Wait for the user to connect the app.`,
  };
}
