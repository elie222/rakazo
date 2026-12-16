import type { ImportedMcpServer } from "@rakazo/adapters";
import type {
  ConnectionCatalogItem,
  McpServerConfigInput,
  McpSourcePreset,
} from "@rakazo/contracts";
import { matchManagedCatalogPreset, mcpPresetForEndpoint } from "@rakazo/core";

function hasImportedHeaderValue(config: McpServerConfigInput): boolean {
  if (config.transport === "stdio") return false;
  return Object.values(config.headers ?? {}).some((value) => value.trim().length > 0);
}

/** True when an imported server's endpoint matches a built-in preset and carries no custom headers. */
export function isManagedPresetCandidate(config: McpServerConfigInput): boolean {
  return (
    config.transport !== "stdio" &&
    !hasImportedHeaderValue(config) &&
    Boolean(mcpPresetForEndpoint(config.endpoint))
  );
}

/**
 * Splits imported MCP servers whose endpoint matches a built-in preset covered by a managed
 * connector catalog, deduplicating by managed app so multi-account exports produce one card.
 */
export async function partitionManagedImportApps<T extends ImportedMcpServer>(
  servers: readonly T[],
  loadCatalog?: () => Promise<ConnectionCatalogItem[]>,
): Promise<{
  managedApps: ConnectionCatalogItem[];
  remainingServers: T[];
}> {
  const candidatePresets = new Map<string, McpSourcePreset>();
  for (const server of servers) {
    if (server.config.transport === "stdio" || hasImportedHeaderValue(server.config)) continue;
    const preset = mcpPresetForEndpoint(server.config.endpoint);
    if (preset) candidatePresets.set(server.id, preset);
  }
  const catalog = candidatePresets.size > 0 && loadCatalog ? await loadCatalog() : [];
  const managedApps: ConnectionCatalogItem[] = [];
  const seen = new Set<string>();
  const remainingServers: T[] = [];
  for (const server of servers) {
    const preset = candidatePresets.get(server.id);
    const managed = preset ? matchManagedCatalogPreset(catalog, preset) : undefined;
    if (managed) {
      const key = `${managed.connectorId}:${managed.slug.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        managedApps.push(managed);
      }
      continue;
    }
    remainingServers.push(server);
  }
  return { managedApps, remainingServers };
}

/** True when an imported remote server matches a browser OAuth preset and carries no headers. */
export function importedServerNeedsOAuth(
  config: McpServerConfigInput,
  endpoint: string | null,
): boolean {
  if (config.transport === "stdio" || hasImportedHeaderValue(config)) return false;
  const preset = mcpPresetForEndpoint(endpoint);
  return Boolean(preset?.signIn && !preset.deviceFlow);
}
