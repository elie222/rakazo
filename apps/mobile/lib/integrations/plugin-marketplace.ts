import type {
  CapabilityInstall,
  ConnectionCatalogItem,
  PluginMarketplaceEntry,
} from "@autobots/contracts";
import { installedPluginParts, installedPluginSelection, pluginSite } from "@autobots/core";

/** What the plugin screen needs, from a catalog entry or a pasted GitHub URL. */
export type PluginParams = {
  source: string;
  installedSource: string;
  installId?: string;
  organization?: "1";
  name: string;
  description?: string;
  logo?: string;
  site?: string;
  managedConnectorId?: string;
  managedSlug?: string;
  /** "1" when opened from Skills: only the plugin's skills are added there. */
  skillsOnly?: string;
};

export function pluginParams(entry: PluginMarketplaceEntry): PluginParams {
  const site = pluginSite(entry);
  return {
    source: entry.source,
    installedSource: entry.installedSource,
    name: entry.displayName,
    ...(entry.description ? { description: entry.description } : {}),
    ...(entry.logo ? { logo: entry.logo } : {}),
    ...(site ? { site } : {}),
  };
}

export function gitImportParams(url: string): PluginParams {
  const source = url.trim().replace(/\/$/, "");
  return { source, installedSource: source, name: source.split("/").pop() || source };
}

/** The plugin screen connects this managed app instead of the plugin's own connector. */
export function managedPluginParams(
  entry: PluginMarketplaceEntry,
  app: ConnectionCatalogItem,
): PluginParams {
  return {
    ...pluginParams(entry),
    name: app.name,
    ...(app.logo ? { logo: app.logo } : {}),
    managedConnectorId: app.connectorId,
    managedSlug: app.slug,
  };
}

export function hasPluginConnector(install: CapabilityInstall): boolean {
  return installedPluginParts(install.config).includes("connector");
}

/**
 * Where a plugin's source can be read: its repository, or the pinned subfolder in it. Null when
 * the source is not a web address, such as a bare name, so there is nothing to open.
 */
export function sourceHref(source: string, sha: string | undefined): string | null {
  const [repo = "", subdir] = source.split("#");
  if (!/^https?:\/\//i.test(repo)) return null;
  return subdir ? `${repo}/tree/${sha ?? "HEAD"}/${subdir}` : repo;
}

export function installedPluginParams(
  install: CapabilityInstall,
  entries: readonly PluginMarketplaceEntry[],
): PluginParams {
  const { organization, ...selection } = installedPluginSelection(install, entries);
  return { ...selection, ...(organization ? { organization: "1" } : {}) };
}

export { pluginSkillCount, skillPacks } from "@autobots/core";
