import type { CapabilityInstall, McpServer, PluginPart, PluginPreview } from "@rakazo/contracts";
import { PluginPartSchema } from "@rakazo/contracts";
import {
  browsablePlugins,
  catalogMcpServers,
  installedPluginParts,
  pluginInstallIsReadOnly,
  selectPluginInstall,
} from "@rakazo/core/app-catalog";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { reply, rethrowBake, rpc } from "../api/client.ts";
import { initial } from "../common/initial.ts";
import { readCatalog } from "./apps.ts";
import { installAvailability, installReachesOtherSpaces, serverRow } from "./owned.ts";

const NO_PLUGINS: Result<"plugins"> = { loaded: false, failed: false, rows: [] };

const NO_PLUGIN: Result<"plugin"> = {
  loaded: false,
  error: "",
  name: "",
  description: "",
  installId: "",
  skills: [],
  servers: [],
  hasSkills: false,
  hasConnector: false,
  skillsOn: false,
  connectorOn: false,
  readOnly: false,
  everywhere: false,
  availabilityLoadFailed: false,
  availability: { allSpaces: false, spaceIds: [], choices: [] },
  connectors: [],
};

const NOT_FOUND: Result<"catalogSearch"> = { query: "", loaded: false, results: [], error: "" };

async function installedPage(
  store: Store,
  spaceId: string,
  install: CapabilityInstall,
  servers: McpServer[],
): Promise<Result<"plugin">> {
  const readAvailability = Boolean(install.availability) && !install.organization;
  const navigation = readAvailability
    ? await bestEffort(
        "Read Exact plugin Spaces",
        rpc(store, "spaces/list", {}, { space: spaceId }),
      )
    : undefined;
  const parts = installedPluginParts(install.config);
  const connectors = servers.filter((server) => server.installId === install.id);
  const availability = installAvailability(install, navigation?.spaces ?? []);
  return {
    ...NO_PLUGIN,
    loaded: true,
    name: install.name,
    installId: install.id,
    servers: connectors.map((server) => server.name),
    hasSkills: true,
    hasConnector: true,
    skillsOn: parts.includes("skills"),
    connectorOn: parts.includes("connector"),
    readOnly: pluginInstallIsReadOnly(install, false, false),
    everywhere: installReachesOtherSpaces(install),
    availabilityLoadFailed: readAvailability && !navigation,
    availability,
    connectors: connectors.map(serverRow),
  };
}

function partsOf(names: string[]): PluginPart[] {
  return names.map((name) => PluginPartSchema.parse(name));
}

export const pluginSources: Pick<
  Sources,
  "plugins" | "plugin" | "setPluginParts" | "catalogSearch"
> = {
  // Plugins that connect something, one row per brand: a managed app's plugin is not listed again.
  plugins: async ([signedIn, spaceId], store) => {
    if (!signedIn || !spaceId) return NO_PLUGINS;
    const scope = { space: spaceId };
    try {
      const [marketplace, { catalog }, installs] = await Promise.all([
        rpc(store, "marketplace/catalog", { query: "" }, scope),
        readCatalog(store, spaceId),
        rpc(store, "capabilities/list", undefined, scope),
      ]);
      const installed = new Set(
        installs.filter((install) => install.kind === "plugin").map(({ source }) => source),
      );
      const { plugins } = browsablePlugins(marketplace.entries, catalog);
      return {
        loaded: true,
        failed: false,
        rows: plugins.map((entry) => ({
          source: entry.source,
          installedSource: entry.installedSource,
          name: entry.displayName,
          description: entry.description,
          logo: entry.logo ?? "",
          initial: initial(entry.displayName),
          installed: installed.has(entry.installedSource),
        })),
      };
    } catch (error) {
      rethrowBake(error);
      return { ...NO_PLUGINS, loaded: true, failed: true };
    }
  },

  // A plugin's page: an installed one from what it saved, any other from a fresh preview, since
  // its publisher can change it at any time.
  plugin: async ([spaceId, source, installId], store) => {
    if (!spaceId || (!source && !installId)) return NO_PLUGIN;
    const scope = { space: spaceId };
    const [installs, servers] = await Promise.all([
      rpc(store, "capabilities/list", undefined, scope),
      rpc(store, "mcp/servers/list", undefined, scope),
    ]);
    const saved = selectPluginInstall(installs, [source], installId || undefined, false);
    if (saved) return installedPage(store, spaceId, saved, servers);
    const previews: PluginPreview[] = [];
    const { error } = await reply(async () => {
      previews.push(await rpc(store, "capabilities/pluginPreview", { source }, scope));
    });
    const [preview] = previews;
    if (!preview) return { ...NO_PLUGIN, loaded: true, error };
    // A pasted address can differ from the source an install is saved under.
    const installed = selectPluginInstall(installs, [preview.installedSource], undefined, false);
    if (installed) return installedPage(store, spaceId, installed, servers);
    return {
      ...NO_PLUGIN,
      loaded: true,
      name: preview.name,
      description: preview.description,
      skills: preview.skills.map((skill) => skill.name),
      servers: preview.mcpServers.map((server) => server.name),
      hasSkills: preview.skills.length > 0,
      hasConnector: preview.mcpServers.length > 0,
    };
  },

  // The first part installs the plugin at the previewed version; later changes keep that version,
  // and turning every part off removes it.
  setPluginParts: ([spaceId, source, installId, parts], store) =>
    reply(async () => {
      const scope = { space: spaceId };
      if (installId) {
        await rpc(
          store,
          "capabilities/pluginParts",
          { id: installId, parts: partsOf(parts) },
          scope,
        );
        return;
      }
      if (parts.length === 0) return;
      const preview = await rpc(store, "capabilities/pluginPreview", { source }, scope);
      await rpc(
        store,
        "capabilities/install",
        {
          kind: "plugin",
          name: preview.name,
          source: preview.pinnedSource ?? source,
          pluginDigest: preview.digest,
          config: {},
          pluginParts: partsOf(parts),
        },
        scope,
      );
    }),

  // Servers a catalog search finds: by domain, or in the public MCP directory.
  catalogSearch: async ([spaceId, query, publicCatalog], store) => {
    const trimmed = query.trim();
    if (!spaceId || !trimmed) return NOT_FOUND;
    let results: Result<"catalogSearch">["results"] = [];
    const { error } = await reply(async () => {
      const found = await rpc(
        store,
        "capabilities/catalogSearch",
        { query: trimmed, usePublicCatalog: publicCatalog },
        { space: spaceId },
      );
      const servers = publicCatalog
        ? catalogMcpServers(found.results).map((server) => ({
            name: server.name,
            source: server.source,
            domain: "",
            kind: "mcp",
            auth: server.auth?.type ?? "none",
            header: server.auth?.headerName ?? "",
          }))
        : found.results.flatMap((result) =>
            result.surfaces
              .filter(
                (surface) =>
                  surface.source && (surface.kind === "mcp" || surface.kind === "openapi"),
              )
              .map((surface) => ({
                name: result.name,
                source: surface.source ?? "",
                domain: result.domain,
                kind: surface.kind === "openapi" ? "api" : "mcp",
                auth: surface.auth?.type ?? "none",
                header: surface.auth?.headerName ?? "",
              })),
          );
      results = servers.map((server) => ({ ...server, oauth: server.auth === "oauth" }));
    });
    return { query: trimmed, loaded: true, results, error };
  },
};
