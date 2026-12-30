type ProductChangelogPlatform = "web" | "desktop" | "mobile";

/** Live in-app mini-UI preview ids rendered with real product components on web and mobile. */
export type ProductChangelogPreviewId =
  | "bot-avatar-styles"
  | "live-voice-chat"
  | "point-and-ask"
  | "dev-sandboxes";

type ProductChangelogSettingsSection =
  | "general"
  | "organization"
  | "spaces"
  | "space"
  | "models"
  | "memory"
  | "voice"
  | "confirmations"
  | "vault"
  | "messaging"
  | "wallet"
  | "usage"
  | "computer"
  | "labs"
  | "billing"
  | "updates";

export type ProductChangelogAction =
  | { readonly kind: "settings"; readonly section: ProductChangelogSettingsSection }
  | { readonly kind: "integrations" }
  | { readonly kind: "skills" }
  | { readonly kind: "templates" }
  | { readonly kind: "new-bot" }
  | { readonly kind: "routines" }
  | { readonly kind: "url"; readonly href: string };

export interface ProductChangelogEntry {
  /** Stable kebab-case slug, e.g. "2026-12-bot-avatars". Never rename once shipped. */
  readonly id: string;
  /** ISO 8601 timestamp when the feature shipped. Accounts created after it skip this entry. */
  readonly publishedAt: string;
  /** Short title (2-4 words). */
  readonly title: string;
  /** One short line describing what is new. */
  readonly summary: string;
  /** Action button label when `action` is set (e.g. "Customize avatars"). */
  readonly actionLabel?: string;
  /** Where clicking the action button takes the user. */
  readonly action?: ProductChangelogAction;
  /** Platforms where this entry applies. Omit for all platforms. */
  readonly platforms?: readonly ProductChangelogPlatform[];
  /** Live mini-UI preview rendered with real product components. */
  readonly preview?: ProductChangelogPreviewId;
}

/**
 * Curated highlights shown in the in-product changelog card (newest first).
 * Keep entries rare and high-signal — see `.agents/skills/product-changelog/SKILL.md`.
 */
export const PRODUCT_CHANGELOG: readonly ProductChangelogEntry[] = [];

/**
 * Previously shipped changelog ids suppressed in `me.dismissedChangelogIds` so already-installed
 * mobile and desktop builds hide them immediately without waiting on a new store release.
 */
export const HIDDEN_PRODUCT_CHANGELOG_IDS: readonly string[] = [
  "2026-12-bot-avatar-styles",
  "2026-12-live-voice-chat",
  "2026-12-use-your-computer",
  "2026-12-point-and-ask",
  "2026-12-dev-sandboxes",
];

const DEFAULT_MAX_VISIBLE = 5;

export function visibleProductChangelogEntries({
  entries = PRODUCT_CHANGELOG,
  dismissedIds,
  accountCreatedAt,
  platform,
  maxCount = DEFAULT_MAX_VISIBLE,
}: {
  entries?: readonly ProductChangelogEntry[];
  dismissedIds: readonly string[];
  accountCreatedAt?: string | Date | null;
  platform: ProductChangelogPlatform;
  maxCount?: number;
}): ProductChangelogEntry[] {
  const createdMs = accountCreatedAt ? new Date(accountCreatedAt).getTime() : Number.NaN;
  // Require accountCreatedAt so cached startup state and older servers never flash stale updates.
  if (!Number.isFinite(createdMs)) return [];
  const dismissed = new Set(dismissedIds);

  return entries
    .filter((entry) => {
      if (dismissed.has(entry.id)) return false;
      if (entry.platforms && !entry.platforms.includes(platform)) return false;
      const publishedMs = new Date(entry.publishedAt).getTime();
      if (Number.isFinite(publishedMs) && publishedMs < createdMs) return false;
      return true;
    })
    .sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime())
    .slice(0, maxCount);
}

const MAX_DISMISSED_CHANGELOG_IDS = 200;

/** Merges newly dismissed changelog ids into the stored list, dropping unknown ids and capping size. */
export function mergeDismissedChangelogIds(
  existing: readonly string[],
  added: readonly string[],
  knownIds?: ReadonlySet<string>,
): string[] {
  const seen = new Set(existing);
  const next = [...existing];
  for (const id of added) {
    if (knownIds && !knownIds.has(id)) continue;
    if (!seen.has(id)) {
      seen.add(id);
      next.push(id);
    }
  }
  return next.length > MAX_DISMISSED_CHANGELOG_IDS
    ? next.slice(next.length - MAX_DISMISSED_CHANGELOG_IDS)
    : next;
}
