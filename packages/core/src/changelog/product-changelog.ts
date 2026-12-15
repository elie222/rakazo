type ProductChangelogPlatform = "web" | "desktop" | "mobile";

/** Live in-app mini-UI preview ids rendered with real product components on web and mobile. */
export type ProductChangelogPreviewId =
  | "bot-avatar-styles"
  | "live-voice-chat"
  | "use-your-computer"
  | "dev-sandboxes";

export type ProductChangelogSettingsSection =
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
  /** Longer explanation shown when the user clicks the card to open the detail dialog. */
  readonly details?: string;
  /** Optional blog post or changelog URL opened via "Read more" in the detail dialog. */
  readonly readMoreUrl?: string;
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
export const PRODUCT_CHANGELOG: readonly ProductChangelogEntry[] = [
  {
    id: "2026-12-bot-avatar-styles",
    publishedAt: "2026-12-15T00:00:00Z",
    title: "Bot avatar styles",
    summary: "Switch between avatar packs for all your bots in General settings.",
    details:
      "Choose a default look for your bots from Original, Graphic, Matte, Birds, and Minimal, customize accessories and outfits in Avatar Studio, or start a Custom style generation request.",
    readMoreUrl: "https://rakazo.com/changelog",
    actionLabel: "Customize avatars",
    action: { kind: "settings", section: "general" },
    preview: "bot-avatar-styles",
  },
  {
    id: "2026-12-live-voice-chat",
    publishedAt: "2026-12-14T18:00:00Z",
    title: "Live voice chat",
    summary: "Talk to bots in real time with OpenAI, Gemini Live, or xAI voice.",
    details:
      "Start low-latency speech-to-speech conversations with instant barge-in and automatic fallback to turn-based voice. Voice settings also reuse your connected OpenAI and Google model keys.",
    readMoreUrl: "https://rakazo.com/changelog",
    actionLabel: "Open voice settings",
    action: { kind: "settings", section: "voice" },
    preview: "live-voice-chat",
  },
  {
    id: "2026-12-use-your-computer",
    publishedAt: "2026-12-14T12:00:00Z",
    title: "Let bots use your computer",
    summary: "Bots can see and control apps on your Mac or Windows desktop with approval.",
    details:
      "Turn on Let bots use this computer in Settings → Computers to let bots work directly in your desktop apps. Access asks for approval on the first use of each app in a Space.",
    readMoreUrl: "https://rakazo.com/changelog",
    actionLabel: "Computer settings",
    action: { kind: "settings", section: "computer" },
    platforms: ["desktop"],
    preview: "use-your-computer",
  },
  {
    id: "2026-12-dev-sandboxes",
    publishedAt: "2026-12-14T06:00:00Z",
    title: "Disposable dev sandboxes",
    summary: "Ask any bot in chat to spin up a Linux sandbox or save a Space template.",
    details:
      "No setup toggle needed — on a supported computer provider, just ask a bot in chat to launch a fresh Linux sandbox for builds or tests, or save its configured environment as a reusable Space template.",
    readMoreUrl: "https://rakazo.com/changelog",
    preview: "dev-sandboxes",
  },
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
