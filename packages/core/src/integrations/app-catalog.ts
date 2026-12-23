/**
 * What a client needs to list the app catalog, connect and manage apps, MCP servers, tool sources
 * and plugins, without loading the rest of core.
 */
export { reachesOtherSpaces } from "../account/space-availability.js";
export { appToolLabel, humanizeToolName } from "../messages/events.js";
export { connectedAppMarks } from "./connected-apps.js";
export type { CatalogConnectionTarget, ConnectionOwnerChoice } from "./connection-catalog.js";
export {
  catalogConnectionBegin,
  catalogItemAccounts,
  catalogItemKey,
  catalogWithOrganizationConnections,
  isCatalogItemConnected,
  nextCatalogAccountLabel,
} from "./connection-catalog.js";
export { buildFeaturedConnectorTiles, matchFeaturedConnectorId } from "./featured-connectors.js";
export type { CatalogMcpServer } from "./integration-catalog.js";
export {
  addedMcpEndpoints,
  addMenuPresets,
  browseMcpPresets,
  catalogMcpServers,
  presetAuth,
  presetsOutsideCatalog,
  publicMcpCatalogQuery,
} from "./integration-catalog.js";
export { customMcpServerInput, deriveMcpSlug } from "./mcp.js";
export type { McpServerAccess, RemoteMcpServerEdit } from "./mcp-server-update.js";
export {
  mcpAdvancedInUse,
  mcpHeaderRows,
  mcpHeaderRowsValid,
  mcpOAuthClientInput,
  mcpServerHeaders,
  mcpToolAccess,
  remoteMcpServerChanged,
  remoteMcpServerEdit,
  remoteMcpServerUpdate,
  sameMcpServerAccess,
} from "./mcp-server-update.js";
export {
  browsablePlugins,
  filterPlugins,
  installedPluginParts,
  installedPluginSelection,
  installedPluginSkills,
  matchesPluginBrowse,
  matchesWordPrefixes,
  OTHER_PLUGINS,
  pluginBrands,
  pluginCategories,
  pluginInstallIsReadOnly,
  pluginInstallScope,
  pluginSearchText,
  pluginSkillCount,
  selectPluginInstall,
  skillPacks,
} from "./plugin-catalog.js";
