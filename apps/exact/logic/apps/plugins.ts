import type { CapabilityInstall, McpServer, PluginPart, PluginPreview } from "@rakazo/contracts";
import { PluginPartSchema } from "@rakazo/contracts";
import {
  browsablePlugins,
  catalogItemKey,
  catalogMcpServers,
  installedPluginParts,
  installedPluginSkills,
  matchesPluginBrowse,
  OTHER_PLUGINS,
  pluginBrands,
  pluginCategories,
  pluginInstallIsReadOnly,
  pluginSearchText,
  selectPluginInstall,
} from "@rakazo/core/app-catalog";
import { canShareWithOrganization, organizationOfSpace } from "@rakazo/core/organizations";
import { pluginCategoryName } from "@rakazo/i18n/plugin-category-messages";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { reply, rethrowBake, rpc } from "../api/client.ts";
import { initial } from "../common/initial.ts";
import { readCatalog } from "./apps.ts";
import { installAvailability, installReachesOtherSpaces, serverRow } from "./owned.ts";

const NO_PLUGINS: Result<"plugins"> = {
  spaceId: "",
  loaded: false,
  failed: false,
  rows: [],
  brands: [],
  categories: [],
};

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
  organization: false,
  canShare: false,
  everywhere: false,
  availabilityLoadFailed: false,
  availability: { allSpaces: false, spaceIds: [], choices: [] },
  connectors: [],
};

const NOT_FOUND: Result<"catalogSearch"> = { query: "", loaded: false, results: [], error: "" };

async function canSharePlugin(store: Store, spaceId: string): Promise<boolean> {
  const list = await bestEffort(
    "Read Exact plugin organization",
    rpc(store, "organizations/list", undefined, { space: spaceId }),
  );
  return canShareWithOrganization(organizationOfSpace(list?.organizations ?? [], spaceId));
}

async function installedPage(
  store: Store,
  spaceId: string,
  install: CapabilityInstall,
  servers: McpServer[],
  canShare: boolean,
): Promise<Result<"plugin">> {
  const readAvailability = Boolean(install.availability) && !install.organization;
  const navigation = readAvailability
    ? await bestEffort(
        "Read Exact plugin Spaces",
        rpc(store, "spaces/list", {}, { space: spaceId }),
      )
    : undefined;
  const parts = installedPluginParts(install.config);
  const skills = installedPluginSkills(install.config);
  const skillsOn = parts.includes("skills");
  const connectors = servers.filter((server) => server.installId === install.id);
  const availability = installAvailability(install, navigation?.spaces ?? []);
  return {
    ...NO_PLUGIN,
    loaded: true,
    name: install.name,
    skills: skills?.map((skill) => skill.name) ?? [],
    installId: install.id,
    servers: connectors.map((server) => server.name),
    hasSkills: skillsOn || skills === undefined || skills.length > 0,
    hasConnector: true,
    skillsOn,
    connectorOn: parts.includes("connector"),
    readOnly: pluginInstallIsReadOnly(install, Boolean(install.organization), canShare),
    organization: Boolean(install.organization),
    canShare,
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
  "plugins" | "browsePlugins" | "plugin" | "setPluginParts" | "catalogSearch"
> = {
  // Plugins that connect something, one row per brand: a managed app's plugin is not listed again.
  plugins: async ([signedIn, spaceId], store) => {
    if (!signedIn || !spaceId) return NO_PLUGINS;
    const scope = { space: spaceId };
    try {
      const [marketplace, { catalog }, installs, canShare] = await Promise.all([
        rpc(store, "marketplace/catalog", { query: "" }, scope),
        readCatalog(store, spaceId),
        rpc(store, "capabilities/list", undefined, scope),
        canSharePlugin(store, spaceId),
      ]);
      const personal = new Set<string>();
      const organization = new Set<string>();
      for (const install of installs) {
        if (install.kind === "plugin") {
          (install.organization ? organization : personal).add(install.source);
        }
      }
      const { plugins, pluginForApp } = browsablePlugins(marketplace.entries, catalog);
      const brands = pluginBrands(catalog, pluginForApp);
      const categorized = [...plugins, ...brands.map(({ entry }) => entry)];
      const categories: Result<"plugins">["categories"] = pluginCategories(categorized).map(
        (key) => ({
          key,
          title: pluginCategoryName(key),
        }),
      );
      if (categorized.some(({ category }) => category === null)) {
        categories.push({ key: OTHER_PLUGINS, title: pluginCategoryName(OTHER_PLUGINS) });
      }

      return {
        spaceId,
        loaded: true,
        failed: false,
        categories,
        brands: brands.map(({ item, entry }) => ({
          key: catalogItemKey(item),
          name: item.name,
          category: entry.category ?? "",
          searchText: `${item.name} ${pluginSearchText(entry, pluginCategoryName(entry.category ?? ""))}`,
        })),
        rows: plugins.map((entry) => ({
          source: entry.source,
          installedSource: entry.installedSource,
          name: entry.displayName,
          description: entry.description,
          logo: entry.logo ?? "",
          initial: initial(entry.displayName),
          category: entry.category ?? "",
          searchText: pluginSearchText(entry, pluginCategoryName(entry.category ?? "")),
          installed: canShare
            ? personal.has(entry.installedSource) && organization.has(entry.installedSource)
            : personal.has(entry.installedSource) || organization.has(entry.installedSource),
        })),
      };
    } catch (error) {
      rethrowBake(error);
      return { ...NO_PLUGINS, spaceId, loaded: true, failed: true };
    }
  },

  browsePlugins: ([plugins, query, category]) => {
    const needle = query.trim().toLowerCase();
    const categoryRows = category
      ? plugins.rows.filter((row) =>
          matchesPluginBrowse(
            { category: row.category || null, searchText: row.searchText },
            "",
            category,
          ),
        )
      : plugins.rows;
    const matching = categoryRows.filter((row) =>
      matchesPluginBrowse(
        { category: row.category || null, searchText: row.searchText },
        query,
        null,
        row.name.toLowerCase().includes(needle) || row.description.toLowerCase().includes(needle),
      ),
    );
    return {
      rows: matching.filter((row) => !row.installed),
      ownedSources: category ? matching.map((row) => row.installedSource) : [],
      categorySources: category ? categoryRows.map((row) => row.installedSource) : [],
      brandKeys: category
        ? plugins.brands
            .filter((row) =>
              matchesPluginBrowse(
                { category: row.category || null, searchText: row.searchText },
                query,
                category,
                row.name.toLowerCase().includes(needle),
              ),
            )
            .map(({ key }) => key)
        : [],
    };
  },

  // A plugin's page: an installed one from what it saved, any other from a fresh preview, since
  // its publisher can change it at any time.
  plugin: async ([spaceId, source, installId, organization], store) => {
    if (!spaceId || (!source && !installId)) return NO_PLUGIN;
    const scope = { space: spaceId };
    const [installs, servers, canShare] = await Promise.all([
      rpc(store, "capabilities/list", undefined, scope),
      rpc(store, "mcp/servers/list", undefined, scope),
      canSharePlugin(store, spaceId),
    ]);
    const saved = selectPluginInstall(installs, [source], installId || undefined, organization);
    if (saved) return installedPage(store, spaceId, saved, servers, canShare);
    if (!source)
      return { ...NO_PLUGIN, loaded: true, error: "This plugin is no longer installed." };
    const previews: PluginPreview[] = [];
    const { error } = await reply(async () => {
      previews.push(await rpc(store, "capabilities/pluginPreview", { source }, scope));
    });
    const [preview] = previews;
    if (!preview) return { ...NO_PLUGIN, loaded: true, error };
    // A pasted address can differ from the source an install is saved under.
    const installed = selectPluginInstall(
      installs,
      [preview.installedSource],
      undefined,
      organization,
    );
    if (installed) return installedPage(store, spaceId, installed, servers, canShare);
    return {
      ...NO_PLUGIN,
      loaded: true,
      name: preview.name,
      description: preview.description,
      organization,
      canShare,
      readOnly: pluginInstallIsReadOnly(undefined, organization, canShare),
      skills: preview.skills.map((skill) => skill.name),
      servers: preview.mcpServers.map((server) => server.name),
      hasSkills: preview.skills.length > 0,
      hasConnector: preview.mcpServers.length > 0,
    };
  },

  // The first part installs the plugin at the previewed version; later changes keep that version,
  // and turning every part off removes it.
  setPluginParts: ([spaceId, source, installId, organization, parts], store) =>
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
          ...(organization ? { organization } : {}),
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
