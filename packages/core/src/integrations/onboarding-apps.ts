import type { Connection, ConnectionCatalogItem } from "@rakazo/contracts";
import { isCatalogItemConnected } from "./connection-catalog.js";

/**
 * Top connectors offered during first-run onboarding, ordered by adoption and reliable OAuth
 * completion across personal and work accounts.
 */
const ONBOARDING_FEATURED_SLUGS = [
  "gmail",
  "googlecalendar",
  "googledrive",
  "github",
  "notion",
] as const;

export type OnboardingFeaturedSlug = (typeof ONBOARDING_FEATURED_SLUGS)[number];

type OnboardingFeaturedApp = {
  slug: OnboardingFeaturedSlug;
  item: ConnectionCatalogItem;
  connected: boolean;
};

/** True when Google's OAuth consent screen asks the user to check granular scope boxes. */
export function isGoogleOnboardingSlug(slug: string): boolean {
  const normalized = slug.toLowerCase();
  return normalized === "gmail" || normalized.startsWith("google");
}

/**
 * Match the featured onboarding apps against the deployment's live catalog, preserving order.
 * Returns an empty list when no managed integration provider is configured.
 */
export function pickOnboardingApps(
  catalog: readonly ConnectionCatalogItem[],
  connections: readonly Connection[],
): OnboardingFeaturedApp[] {
  const bySlug = new Map<string, ConnectionCatalogItem>();
  for (const item of catalog) {
    const key = item.slug.toLowerCase();
    if (!bySlug.has(key)) bySlug.set(key, item);
  }
  const picked: OnboardingFeaturedApp[] = [];
  for (const slug of ONBOARDING_FEATURED_SLUGS) {
    const item = bySlug.get(slug);
    if (!item) continue;
    picked.push({
      slug,
      item,
      connected: isCatalogItemConnected(connections, item),
    });
  }
  return picked;
}

/** The next unconnected featured app for the progressive primary CTA, or null once all are set. */
export function nextOnboardingApp(
  apps: readonly OnboardingFeaturedApp[],
): OnboardingFeaturedApp | null {
  return apps.find((app) => !app.connected) ?? null;
}
