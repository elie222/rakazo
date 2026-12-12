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
  prisma: Pick<PrismaClient, "capabilityInstall" | "mcpServer">,
  scope: { spaceId: string; userId: string },
  presets: readonly McpSourcePreset[],
): Promise<ConnectorCatalogItem[]> {
  if (presets.length === 0) return [];
  const where = personalOrOrganizationItemIn(scope);
  const [installs, servers] = await Promise.all([
    prisma.capabilityInstall.findMany({
      where: { ...where, kind: "mcp" },
      select: { source: true, secretId: true, config: true },
    }),
    prisma.mcpServer.findMany({
      where: { ...where, enabled: true, endpoint: { not: null } },
      select: { endpoint: true, secretId: true, name: true, slug: true },
    }),
  ]);
  const saved = [
    ...installs.map((row) => ({
      url: normalizeEndpoint(row.source),
      secretId: row.secretId,
      presetId: installPresetId(row.config),
      nameKey: null as string | null,
      slugKey: null as string | null,
    })),
    ...servers.map((row) => ({
      url: normalizeEndpoint(row.endpoint),
      secretId: row.secretId,
      presetId: null as string | null,
      nameKey: row.name ? presetKey(row.name) : null,
      slugKey: row.slug ? presetKey(row.slug) : null,
    })),
  ];
  const eligibleRows = (noAuth: boolean) =>
    noAuth ? saved : saved.filter((row) => Boolean(row.secretId));
  return presets.map((preset) => {
    const rows = eligibleRows(Boolean(preset.noAuth));
    const fixedUrl = normalizeEndpoint(preset.url);
    let connected: boolean;
    if (fixedUrl !== null) {
      connected = rows.some((row) => row.url === fixedUrl);
    } else {
      const defaultUrl = normalizeEndpoint(preset.defaultUrl);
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
  preset: McpSourcePreset,
): Promise<boolean> {
  const items = await mcpPresetCatalogItems(prisma, scope, [preset]);
  return items[0]?.connected === true;
}

/**
 * The catalog's entry for an app, and whether its saved sign-in gives it tools: `works` is
 * undefined when the organization's shared sign-in or the member's own account could not be
 * checked.
 */
export async function appSignIn(
  providers: ManagedConnectorProvider[],
  context: AdapterContext,
  app: string,
  options: {
    prisma?: Pick<PrismaClient, "capabilityInstall" | "mcpServer">;
    presets?: readonly McpSourcePreset[];
  } = {},
) {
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
  const presetCatalog =
    options.presets?.length && options.prisma
      ? await mcpPresetCatalogItems(options.prisma, context, options.presets)
      : [];
  const catalog = appendPresetsOutsideCatalog(managedCatalog, presetCatalog);
  // An app connected through any provider counts, even if another provider lists it first.
  const entry =
    matchAppCatalog(
      catalog.filter((item) => item.connected),
      app,
    ) ?? matchAppCatalog(catalog, app);
  if (!entry) return null;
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
  const needsReconnect =
    !orgOnly && entry.connected && provider?.needsReconnect
      ? await bestEffort("check app sign-in", provider.needsReconnect(context, entry.slug))
      : false;
  const reconnect = orgOnly
    ? checkShared &&
      sharedAccounts.every((row) =>
        checkShared({ provider: entry.slug, providerRef: row.providerRef ?? null }),
      )
    : needsReconnect;
  const unknown = orgOnly ? !checkShared : needsReconnect === undefined;
  return {
    entry,
    reconnect: Boolean(reconnect),
    works: unknown ? undefined : entry.connected && !reconnect,
    organizationConnectionId: orgOnly ? shared.id : undefined,
  };
}

/**
 * Catalog data is the only source of card content; serialize dedupe with the message write.
 * `acrossRuns` reuses a pending card the same person already has among the chat's recent
 * messages, from any of their runs.
 */
export async function connectApp(
  deps: { prisma: PrismaClient; events: ThreadEvents },
  providers: ManagedConnectorProvider[],
  context: AdapterContext,
  target: { id: string; spaceId: string; threadId: string; botId: string },
  app: unknown,
  effectId: string,
  presets: readonly McpSourcePreset[] = [],
  options: {
    onCard?: (app: {
      connectorId: string;
      slug: string;
      name: string;
      organizationConnectionId?: string;
    }) => Promise<void>;
    acrossRuns?: boolean;
  } = {},
) {
  if (typeof app !== "string" || !app.trim() || app.length > 100) {
    return { error: "Provide an app name or slug of at most 100 characters." };
  }
  const signIn = await appSignIn(providers, context, app, { prisma: deps.prisma, presets });
  if (!signIn) return { error: "No such app is available in the connector catalog." };
  const { entry, reconnect, organizationConnectionId } = signIn;
  try {
    await assertToolAllowed(deps.prisma, context, [spaceToolKey("app", entry.slug)]);
  } catch (error) {
    if (error instanceof ToolNotAllowedError) return { error: error.message };
    throw error;
  }
  if (signIn.works !== false)
    return {
      status: "connected",
      message: "This app is already connected and its tools are available.",
    };
  const block = {
    ...appConnectCard({ ...entry, connected: false }),
    ...(organizationConnectionId ? { organizationConnectionId } : {}),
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
      where: { threadId: target.threadId, ...(options.acrossRuns ? {} : { runId: target.id }) },
      select: { id: true, blocks: true, runId: true },
      orderBy: { createdAt: "desc" },
      take: RECENT_MESSAGES,
    });
    const pendingRunIds = recent
      .filter((message) =>
        storedMessageBlocks(message).some(
          (candidate) =>
            matchesAppConnection(candidate, entry.connectorId, entry.slug, DEFAULT_CONNECTOR_ID) &&
            candidate.status === "pending" &&
            candidate.organizationConnectionId === block.organizationConnectionId,
        ),
      )
      .flatMap((message) => (message.runId ? [message.runId] : []));
    // Another member's card in a shared chat is theirs to act on.
    const shown = options.acrossRuns
      ? pendingRunIds.length > 0 &&
        (await tx.run.count({ where: { id: { in: pendingRunIds }, userId: context.userId } })) > 0
      : pendingRunIds.length > 0;
    if (shown) return null;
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
  // The card is saved, so open chats catch up on their next read and its follow-up still runs.
  if (committed)
    await bestEffort(
      "app card notify",
      deps.events.notify(
        target.threadId,
        committed.seq,
        committed.firstResponse ? target.id : undefined,
      ),
    );
  if (options.onCard)
    await bestEffort(
      "app card follow-up",
      options.onCard({
        ...entry,
        ...(organizationConnectionId ? { organizationConnectionId } : {}),
      }),
    );
  const shown = committed ? "Connection card shown." : "Connection card already shown.";
  return {
    status: "pending",
    message: reconnect
      ? `${shown} The saved connection gives this app no tools, so the user must reconnect it. Wait for them to do so.`
      : `${shown} Wait for the user to connect the app.`,
  };
}
