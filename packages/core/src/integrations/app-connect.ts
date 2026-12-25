import type {
  Connection,
  ConnectionCatalogItem,
  McpServer,
  McpSourcePreset,
  MessageBlock,
} from "@rakazo/contracts";
import { sliceWellFormed } from "../primitives/utf8.js";
import { connectionLabelFrom } from "./connection-catalog.js";
import { featuredConnectorProvidersMatch, normalizeConnectorKey } from "./featured-connectors.js";
import { presetAuth } from "./integration-catalog.js";
import { MCP_SOURCE_PRESETS } from "./mcp-source-presets.js";

/** Synthetic connector id for inline `app_connect` cards backed by a built-in MCP preset. */
export const MCP_PRESET_CONNECTOR_ID = "mcp_preset";

export type AppConnectBlock = Extract<MessageBlock, { kind: "app_connect" }>;

/** Built-in MCP preset for an `app_connect` block, when the card is preset-backed. */
export function mcpPresetForBlock(
  block: Pick<AppConnectBlock, "connectorId" | "provider">,
): McpSourcePreset | undefined {
  if (block.connectorId !== MCP_PRESET_CONNECTOR_ID) return undefined;
  const preset = MCP_SOURCE_PRESETS.find(
    (entry) => entry.id.toLowerCase() === block.provider.toLowerCase(),
  );
  if (!preset) return undefined;
  const { signInOrigins: _, replacedBy: __, ...publicPreset } = preset;
  return publicPreset;
}

/** A fixed browser OAuth preset can resume the same chat card on any client. */
export function appOAuthRequest(
  block: AppConnectBlock,
  botId?: string,
  threadId?: string,
  messageId?: string,
) {
  const preset = mcpPresetForBlock(block);
  if (!preset?.url || !preset.signIn || preset.deviceFlow || !botId || !threadId || !messageId)
    return;
  const id = block.accountServerId ?? block.accountParentId;
  return {
    name: preset.name,
    endpoint: preset.url,
    card: { botId, threadId, messageId, appProvider: block.provider },
    account: id ? { id } : undefined,
  };
}

/** Shared form gating and endpoint resolution for preset-backed `AppConnectCard` on web and mobile. */
export function mcpPresetFormState(
  preset: McpSourcePreset | undefined,
  input: { endpointUrl: string; token: string },
) {
  const authMode = preset ? presetAuth(preset) : null;
  const hasDeviceFlow = Boolean(preset?.deviceFlow);
  const needsUrl = Boolean(preset && !preset.url);
  const needsToken = !hasDeviceFlow && authMode === "bearer";
  const needsForm = needsUrl || needsToken;
  const endpoint = preset ? (preset.url ?? input.endpointUrl.trim()) : "";
  const token = input.token.trim();
  const canSubmit = (!needsUrl || Boolean(endpoint)) && (!needsToken || Boolean(token));
  return { authMode, hasDeviceFlow, needsUrl, needsToken, needsForm, endpoint, token, canSubmit };
}

/** Shared `capabilities/install` input for non-OAuth MCP presets across every client. */
export function mcpPresetInstallInput(
  preset: Pick<McpSourcePreset, "id" | "name"> & { url: string },
  credential?: string,
) {
  const trimmed = credential?.trim();
  return {
    kind: "mcp" as const,
    name: preset.name,
    source: preset.url,
    ...(trimmed ? { credential: trimmed } : {}),
    config: { preset: preset.id },
  };
}

/** Represent a fixed-URL MCP preset as a catalog item so `find_tool` and `connect_app` share one path. */
export function mcpPresetCatalogItem(
  preset: McpSourcePreset,
  connected: boolean,
): ConnectionCatalogItem {
  return {
    connectorId: MCP_PRESET_CONNECTOR_ID,
    slug: preset.id,
    name: preset.name,
    description: preset.description,
    logo: preset.logo ?? null,
    connected,
    noAuth: Boolean(preset.noAuth),
  };
}

const APP_DESCRIPTIONS: Record<string, string> = {
  slack: "Search, read, and send messages.",
  gmail: "Search, read, draft, and send email.",
  googlecalendar: "Search events and schedule meetings.",
  notion: "Search and edit pages and databases.",
  googledocs: "Draft and edit documents.",
  hackernews: "Search stories and discussions.",
};

export function matchAppCatalog(catalog: ConnectionCatalogItem[], app: string) {
  const query = app.trim().toLowerCase();
  return (
    catalog.find(
      (entry) => entry.slug.toLowerCase() === query || entry.name.toLowerCase() === query,
    ) ??
    catalog.find(
      (entry) =>
        featuredConnectorProvidersMatch(entry.slug, query) ||
        (entry.connectorId === MCP_PRESET_CONNECTOR_ID &&
          entry.slug.toLowerCase().replaceAll("-", " ") === query),
    )
  );
}

/** Like `matchAppCatalog`, but an entry some provider reports connected wins. */
export function matchConnectedAppCatalog(catalog: ConnectionCatalogItem[], app: string) {
  return (
    matchAppCatalog(
      catalog.filter((entry) => entry.connected),
      app,
    ) ?? matchAppCatalog(catalog, app)
  );
}

/** Match a built-in MCP preset to a managed connector catalog entry, preferring a connected one. */
export function matchManagedCatalogPreset(
  catalog: readonly ConnectionCatalogItem[],
  preset: Pick<McpSourcePreset, "id" | "name">,
): ConnectionCatalogItem | undefined {
  const idKey = normalizeConnectorKey(preset.id);
  const nameKey = normalizeConnectorKey(preset.name);
  const matches = (entry: ConnectionCatalogItem) => {
    const slugKey = normalizeConnectorKey(entry.slug);
    return (
      slugKey === idKey ||
      slugKey === nameKey ||
      featuredConnectorProvidersMatch(entry.slug, preset.id) ||
      featuredConnectorProvidersMatch(entry.slug, preset.name)
    );
  };
  return catalog.find((entry) => entry.connected && matches(entry)) ?? catalog.find(matches);
}

export function appConnectCard(entry: ConnectionCatalogItem): AppConnectBlock {
  const curatedDescription = Object.entries(APP_DESCRIPTIONS).find(
    ([slug]) =>
      entry.slug.toLowerCase() === slug || featuredConnectorProvidersMatch(entry.slug, slug),
  )?.[1];
  const catalogDescription = entry.description?.replace(/\s+/g, " ").trim() ?? "";
  const description =
    curatedDescription ??
    (catalogDescription.length > 200
      ? `${sliceWellFormed(catalogDescription, 199).trimEnd()}…`
      : catalogDescription);
  return {
    kind: "app_connect",
    connectorId: entry.connectorId,
    provider: entry.slug,
    name: entry.name,
    description,
    logo: entry.logo ?? null,
    status: entry.connected ? "connected" : "pending",
  };
}

/** `defaultConnectorId` is the connector a card that names none belongs to. */
export function matchesAppConnection(
  block: MessageBlock,
  connectorId: string,
  provider: string,
  defaultConnectorId: string,
): block is AppConnectBlock {
  return (
    block.kind === "app_connect" &&
    (block.connectorId ?? defaultConnectorId) === connectorId &&
    (block.provider.toLowerCase() === provider.toLowerCase() ||
      featuredConnectorProvidersMatch(block.provider, provider))
  );
}

/** The block as connecting the app leaves it: the same block unless it is that app's open card. */
export function connectedAppBlock(
  block: MessageBlock,
  connectorId: string,
  provider: string,
  defaultConnectorId: string,
): MessageBlock {
  return matchesAppConnection(block, connectorId, provider, defaultConnectorId) &&
    block.status !== "connected"
    ? { ...block, status: "connected" }
    : block;
}

export function normalizeMcpEndpoint(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).href;
  } catch {
    return null;
  }
}

/** A quick sign-in must not activate a previous setup for every bot or other Spaces. */
export function requiresMcpAccessReview(
  server: Pick<McpServer, "allBots" | "availability" | "organization">,
) {
  return Boolean(
    server.organization ||
      server.allBots ||
      server.availability?.allSpaces ||
      (server.availability?.spaceIds.length ?? 0) > 1,
  );
}

/** A server is saved before the browser opens. Only a grant proves the user finished sign-in. */
export function directMcpConnection<
  T extends Pick<
    McpServer,
    | "id"
    | "createdAt"
    | "endpoint"
    | "enabled"
    | "accountOfId"
    | "oauthStatus"
    | "blockedByOrganization"
  >,
>(
  preset: Pick<McpSourcePreset, "url">,
  servers: readonly T[],
): { state: "add" | "added" | "reconnect"; server?: T } {
  const endpoint = normalizeMcpEndpoint(preset.url);
  if (!endpoint) return { state: "add" };
  // The list is alphabetical. Match the oldest primary chosen by mcp/servers/connect.
  const server = servers
    .filter(
      (row) =>
        row.enabled &&
        !row.blockedByOrganization &&
        !row.accountOfId &&
        normalizeMcpEndpoint(row.endpoint) === endpoint,
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
  if (!server) return { state: "add" };
  if (server.oauthStatus === "connected") return { state: "added", server };
  return { state: server.oauthStatus === "reconnect" ? "reconnect" : "add", server };
}

/** Shared completion input for inline cards on every client. */
export function appConnectedInput(
  botId: string,
  threadId: string,
  block: AppConnectBlock,
  messageId?: string,
) {
  return {
    botId,
    threadId,
    ...(messageId ? { messageId } : {}),
    ...(block.organizationConnectionId
      ? { organizationConnectionId: block.organizationConnectionId }
      : {}),
    connectorId: block.connectorId,
    provider: block.provider,
  };
}

/** What an app card sends as the new connection's name: its catalog name, kept to a valid label. */
export function appConnectLabel(block: AppConnectBlock) {
  return connectionLabelFrom(block.name, block.provider);
}

export function appConnectState(
  block: AppConnectBlock,
  connections: Connection[] | undefined,
  localStatus: AppConnectBlock["status"],
) {
  const shared = connections?.find((row) => row.id === block.organizationConnectionId);
  return {
    canAuthorize: !block.organizationConnectionId || shared?.manageable === true,
    status:
      block.status === "connected" || shared?.status === "connected" ? "connected" : localStatus,
  } as const;
}

export function appConnectRequest(block: AppConnectBlock) {
  return block.organizationConnectionId
    ? {
        procedure: "connections/reconnectOrganization" as const,
        input: { connectionId: block.organizationConnectionId },
      }
    : {
        procedure: "connections/begin" as const,
        input: {
          connectorId: block.connectorId,
          provider: block.provider,
          displayName: appConnectLabel(block),
        },
      };
}
