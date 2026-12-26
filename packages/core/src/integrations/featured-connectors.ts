import type { ConnectionCatalogItem } from "@rakazo/contracts";

export const FEATURED_CONNECTOR_IDS = [
  "gmail",
  "google-calendar",
  "google-drive",
  "slack",
  "notion",
] as const;

export type FeaturedConnectorId = (typeof FEATURED_CONNECTOR_IDS)[number];

export const FEATURED_CONNECTOR_LABELS: Record<FeaturedConnectorId, string> = {
  gmail: "Gmail",
  "google-calendar": "Google Calendar",
  "google-drive": "Google Drive",
  slack: "Slack",
  notion: "Notion",
};

/** Popular push-trigger apps surfaced for calm discovery in the routine trigger picker. */
export const POPULAR_TRIGGER_APPS = [
  { app: "github", label: "GitHub", site: "https://github.com" },
  { app: "slack", label: "Slack", site: "https://slack.com" },
  { app: "notion", label: "Notion", site: "https://notion.so" },
  { app: "linear", label: "Linear", site: "https://linear.app" },
  { app: "sentry", label: "Sentry", site: "https://sentry.io" },
] as const;

/** Site URLs used to resolve brand favicons for common trigger apps. */
export const TRIGGER_APP_SITES: Record<string, string> = {
  gmail: "https://mail.google.com",
  ...Object.fromEntries(POPULAR_TRIGGER_APPS.map((entry) => [entry.app, entry.site])),
};

const FEATURED_ALIASES: Record<FeaturedConnectorId, readonly string[]> = {
  gmail: ["gmail", "googlemail", "google mail"],
  "google-calendar": ["googlecalendar", "google calendar", "google_calendar", "gcal"],
  "google-drive": ["googledrive", "google drive", "google_drive", "gdrive"],
  slack: ["slack", "slackbot"],
  notion: ["notion", "notion.so"],
};

export type FeaturedConnectorTile = {
  id: FeaturedConnectorId;
  label: string;
  item?: ConnectionCatalogItem;
  /** Catalog has items but none matched this featured connector. */
  missing: boolean;
};

/** Keep catalog screens responsive even when a provider exposes thousands of apps. */
export const CONNECTION_CATALOG_PAGE_SIZE = 60;

export const CONNECTOR_KEY_SEPARATORS = /[^a-z0-9]+/g;

export function normalizeConnectorKey(value: string): string {
  return value.toLowerCase().replace(CONNECTOR_KEY_SEPARATORS, "");
}

export const FEATURED_CONNECTOR_KEYS = new Map(
  FEATURED_CONNECTOR_IDS.flatMap((id) =>
    FEATURED_ALIASES[id].map((alias) => [normalizeConnectorKey(alias), id] as const),
  ),
);

export function matchFeaturedConnectorId(value: string): FeaturedConnectorId | null {
  return FEATURED_CONNECTOR_KEYS.get(normalizeConnectorKey(value)) ?? null;
}

export function mailOrCalendarProvider(provider: string): boolean {
  const featured = matchFeaturedConnectorId(provider);
  const key = normalizeConnectorKey(provider);
  return (
    featured === "gmail" ||
    featured === "google-calendar" ||
    key === "outlook" ||
    key === "outlookcalendar"
  );
}

export function featuredConnectorProvidersMatch(left: string, right: string): boolean {
  if (left === right) return true;
  const leftId = matchFeaturedConnectorId(left);
  const rightId = matchFeaturedConnectorId(right);
  return leftId !== null && leftId === rightId;
}

export function resolveFeaturedCatalogItem(
  id: FeaturedConnectorId,
  catalog: readonly ConnectionCatalogItem[],
): ConnectionCatalogItem | undefined {
  for (const item of catalog) {
    if (matchFeaturedConnectorId(item.slug) === id) return item;
    if (matchFeaturedConnectorId(item.name) === id) return item;
  }
  return undefined;
}

export function buildFeaturedConnectorTiles(
  catalog: readonly ConnectionCatalogItem[],
): FeaturedConnectorTile[] {
  const hasCatalog = catalog.length > 0;
  return FEATURED_CONNECTOR_IDS.map((id) => {
    const item = hasCatalog ? resolveFeaturedCatalogItem(id, catalog) : undefined;
    return {
      id,
      label: FEATURED_CONNECTOR_LABELS[id],
      item,
      missing: hasCatalog && !item,
    };
  });
}

export function filterConnectionCatalogItems(
  catalog: readonly ConnectionCatalogItem[],
  query: string,
): ConnectionCatalogItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    const featuredItems = new Set(buildFeaturedConnectorTiles(catalog).map(({ item }) => item));
    return catalog.filter((item) => !featuredItems.has(item));
  }
  return catalog.filter(
    (item) =>
      item.name.toLowerCase().includes(needle) ||
      item.slug.toLowerCase().includes(needle) ||
      item.connectorId.toLowerCase().includes(needle),
  );
}

/** Loading or unavailable catalogs cannot establish that there are no matching apps. */
export function integrationCatalogsReady({
  catalogLoaded,
  catalogFailed,
  pluginsLoaded,
  pluginsUnavailable,
}: {
  catalogLoaded: boolean;
  catalogFailed: boolean;
  pluginsLoaded: boolean;
  pluginsUnavailable: boolean;
}): boolean {
  return catalogLoaded && !catalogFailed && pluginsLoaded && !pluginsUnavailable;
}
