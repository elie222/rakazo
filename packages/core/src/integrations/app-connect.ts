import type {
  Connection,
  ConnectionCatalogItem,
  McpServer,
  McpServerAccountInput,
  McpSourcePreset,
  MessageBlock,
} from "@rakazo/contracts";
import { sliceWellFormed } from "../primitives/utf8.js";
import { connectionLabelFrom } from "./connection-catalog.js";
import { featuredConnectorProvidersMatch } from "./featured-connectors.js";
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
    ) ?? catalog.find((entry) => featuredConnectorProvidersMatch(entry.slug, query))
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

/** Find the oldest manageable MCP server for a preset endpoint, matching `mcp/servers/connect`. */
export function findOAuthSetupServer<
  T extends {
    endpoint: string | null;
    enabled: boolean;
    accountOfId?: string | null;
    manageable?: boolean;
    createdAt?: string;
  },
>(servers: readonly T[], endpoint: string): T | undefined {
  let normalized: string;
  try {
    normalized = new URL(endpoint).href;
  } catch {
    return undefined;
  }
  let match: T | undefined;
  for (const server of servers) {
    if (!server.enabled || (server.accountOfId ?? null) !== null || server.manageable === false)
      continue;
    if (!server.endpoint) continue;
    let candidate: string;
    try {
      candidate = new URL(server.endpoint).href;
    } catch {
      continue;
    }
    if (candidate !== normalized) continue;
    if (!match || (server.createdAt && (!match.createdAt || server.createdAt < match.createdAt))) {
      match = server;
    }
  }
  return match;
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

/** Keep a cancelled sign-in tied to its new account so retry never creates a second one. */
export async function appConnectAccount(
  parentId: string | undefined,
  endpoint: string,
  name: string | null,
  account: McpServer | null,
  add: (input: McpServerAccountInput) => Promise<McpServer>,
) {
  if (!parentId || name === null) return null;
  return (
    account ?? add({ id: parentId, name: name.trim(), headers: {}, expectedEndpoint: endpoint })
  );
}

/** A saved card must never open a credential form for a different account or address. */
export function appConnectSetupServer(
  servers: readonly McpServer[],
  id: string | undefined,
  endpoint: string,
) {
  return servers.find(
    (server) =>
      server.id === id &&
      server.enabled &&
      server.manageable !== false &&
      !server.organization &&
      server.endpoint &&
      URL.canParse(server.endpoint) &&
      new URL(server.endpoint).href === new URL(endpoint).href,
  );
}
