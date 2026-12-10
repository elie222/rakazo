import type {
  AdapterContext,
  ConnectorCatalogItem,
  ManagedConnectorProvider,
} from "@rakazo/adapter-kit";
import type { McpSourcePreset } from "@rakazo/contracts";
import { spaceToolKey } from "@rakazo/contracts";
import {
  appConnectCard,
  matchAppCatalog,
  matchesAppConnection,
  mcpPresetCatalogItem,
  presetsOutsideCatalog,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  assertToolAllowed,
  createThreadMessageInTransaction,
  personalOrOrganizationItemIn,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  ToolNotAllowedError,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { loadOrganizationReconnectCheck } from "./connection-context.js";
import { DEFAULT_CONNECTOR_ID } from "./connector-registry.js";

const RECENT_MESSAGES = 50;

function normalizeEndpoint(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).href;
  } catch {
    return null;
  }
}

/**
 * Fixed-URL built-in MCP presets as catalog entries, marked connected when the user (or their
 * organization) already has an active install or signed-in MCP server at that endpoint.
 */
export async function mcpPresetCatalogItems(
  prisma: Pick<PrismaClient, "capabilityInstall" | "mcpServer">,
  scope: { spaceId: string; userId: string },
  presets: readonly McpSourcePreset[],
): Promise<ConnectorCatalogItem[]> {
  const fixedPresets = presets.filter((preset): preset is McpSourcePreset & { url: string } =>
    Boolean(preset.url),
  );
  if (fixedPresets.length === 0) return [];
  const where = personalOrOrganizationItemIn(scope);
  const [installs, servers] = await Promise.all([
    prisma.capabilityInstall.findMany({
      where: { ...where, kind: "mcp" },
      select: { source: true },
    }),
    prisma.mcpServer.findMany({
      where: { ...where, enabled: true, endpoint: { not: null } },
      select: { endpoint: true, secretId: true },
    }),
  ]);
  const installUrls = new Set(
    installs
      .map((row) => normalizeEndpoint(row.source))
      .filter((url): url is string => url !== null),
  );
  const serverUrls = new Set(
    servers
      .map((row) => normalizeEndpoint(row.endpoint))
      .filter((url): url is string => url !== null),
  );
  const signedInServerUrls = new Set(
    servers
      .filter((row) => Boolean(row.secretId))
      .map((row) => normalizeEndpoint(row.endpoint))
      .filter((url): url is string => url !== null),
  );
  return fixedPresets.map((preset) => {
    const normalized = normalizeEndpoint(preset.url);
    const connected =
      normalized !== null &&
      (installUrls.has(normalized) ||
        (preset.signIn ? signedInServerUrls.has(normalized) : serverUrls.has(normalized)));
    return mcpPresetCatalogItem(preset, connected);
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
  prisma: Pick<PrismaClient, "capabilityInstall" | "mcpServer">,
  scope: { spaceId: string; userId: string },
  preset: McpSourcePreset & { url: string },
): Promise<boolean> {
  const items = await mcpPresetCatalogItems(prisma, scope, [preset]);
  return items[0]?.connected === true;
}

/** Catalog data is the only source of card content; serialize dedupe with the message write. */
export async function connectApp(
  deps: { prisma: PrismaClient; events: ThreadEvents },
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
    ? await mcpPresetCatalogItems(deps.prisma, context, presets)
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
  if (entry.connected && !reconnect)
    return {
      status: "connected",
      message: "This app is already connected and its tools are available.",
    };
  const block = {
    ...appConnectCard({ ...entry, connected: false }),
    ...(orgOnly ? { organizationConnectionId: shared.id } : {}),
  };
  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM threads WHERE id = ${target.threadId} FOR UPDATE`;
    const nonce = `connect-app:${effectId}`;
    const replayed = await tx.message.findFirst({
      where: { threadId: target.threadId, clientNonce: nonce },
      select: { id: true },
    });
    if (replayed) return null;
    // A later request needs a card tied to its own run, even when the app is the same.
    const recent = await tx.message.findMany({
      where: { threadId: target.threadId, runId: target.id },
      select: { id: true, blocks: true },
      orderBy: { createdAt: "desc" },
      take: RECENT_MESSAGES,
    });
    if (
      recent.some((message) =>
        storedMessageBlocks(message).some(
          (candidate) =>
            matchesAppConnection(candidate, entry.connectorId, entry.slug, DEFAULT_CONNECTOR_ID) &&
            candidate.status === "pending" &&
            candidate.organizationConnectionId === block.organizationConnectionId,
        ),
      )
    )
      return null;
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
  if (committed)
    await deps.events.notify(
      target.threadId,
      committed.seq,
      committed.firstResponse ? target.id : undefined,
    );
  const shown = committed ? "Connection card shown." : "Connection card already shown.";
  return {
    status: "pending",
    message: reconnect
      ? `${shown} The saved connection gives this app no tools, so the user must reconnect it. Wait for them to do so.`
      : `${shown} Wait for the user to connect the app.`,
  };
}
