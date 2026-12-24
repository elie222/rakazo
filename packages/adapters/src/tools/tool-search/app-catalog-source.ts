import type {
  AdapterContext,
  ConnectorCatalogItem,
  ManagedConnectorProvider,
  ToolSearchHit,
} from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";
import { appendPresetsOutsideCatalog } from "../../integrations/connect-app.js";
import type { ToolSearchSource } from "./tool-search.js";

/** Shorter words ("use", "the", "app") would match the start of too many app names. */
const MIN_PREFIX_LENGTH = 4;
const MAX_APP_DESCRIPTION_LENGTH = 200;

/** Common words that appear in many queries and app descriptions without naming a capability. */
const DESCRIPTION_STOP_WORDS = new Set([
  "about",
  "apps",
  "could",
  "from",
  "have",
  "into",
  "more",
  "need",
  "should",
  "some",
  "that",
  "them",
  "then",
  "they",
  "this",
  "tool",
  "tools",
  "want",
  "what",
  "when",
  "where",
  "which",
  "will",
  "with",
  "would",
  "your",
]);

const squash = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/**
 * The apps people can connect, from every app catalog this deployment has: those the request names,
 * whose name starts with one of its words, or whose description matches the requested capability.
 * connect_app takes a hit's id.
 */
export function appCatalogSource(
  providers: readonly ManagedConnectorProvider[],
  context: AdapterContext,
  connectable: (slug: string) => boolean = () => true,
  fallbackEntries?: () => Promise<ConnectorCatalogItem[]>,
): ToolSearchSource {
  const catalog = async () => {
    const results = await Promise.all(
      providers.map((provider) =>
        bestEffort(`app catalog ${provider.describe().id}`, provider.catalog(context)),
      ),
    );
    const managedEntries = results
      .flatMap((result) => result ?? [])
      .map((entry) =>
        context.connectedConnections?.some(
          (account) =>
            account.connectorId === entry.connectorId &&
            account.externalId.toLowerCase() === entry.slug.toLowerCase(),
        )
          ? { ...entry, connected: true }
          : entry,
      );
    const extra = fallbackEntries ? await bestEffort("mcp preset catalog", fallbackEntries()) : [];
    const entries = appendPresetsOutsideCatalog(managedEntries, extra ?? []).filter((entry) =>
      connectable(entry.slug),
    );
    return { entries, incomplete: extra === undefined || results.includes(undefined) };
  };
  return {
    label: "apps",
    async search(query, limit) {
      const queryWords = words(query);
      // Every run of up to four words, joined: "google calendar" names Google Calendar.
      const named = new Set(
        queryWords.flatMap((_, start) =>
          [1, 2, 3, 4].map((length) => queryWords.slice(start, start + length).join("")),
        ),
      );
      const { entries, incomplete } = await catalog();
      const hits = dedupe(entries)
        .map((entry) => ({ entry, rank: appRank(entry, named, queryWords) }))
        .filter(({ rank }) => rank > 0)
        .sort((left, right) => right.rank - left.rank)
        .slice(0, limit)
        .map(({ entry }) => appHit(entry));
      return { hits, incomplete };
    },
    async find(ids) {
      const wanted = new Set(ids.map((id) => id.toLowerCase()));
      // Matched before deduplicating, so a slug only one catalog uses is still found.
      const { entries, incomplete } = await catalog();
      const matches = entries.filter(
        (entry) => wanted.has(entry.slug.toLowerCase()) || wanted.has(entry.name.toLowerCase()),
      );
      return { hits: dedupe(matches).map(appHit), incomplete };
    },
  };
}

/**
 * Name matches outrank description matches: 1000 when whole words of the request name the app,
 * 200 when one names a word of its name, 100 when one starts a word of it, or the count of
 * distinct capability words matching its description. Only whole words count for names, so "box"
 * in "inbox" is not Box and "Pagesnapper" is not Pagesnap, and short words never match part of a
 * name, so "to" or "com" never find "Microsoft To Do" or "Monday.com".
 */
function appRank(entry: ConnectorCatalogItem, named: Set<string>, queryWords: string[]): number {
  const longWords = queryWords.filter((word) => word.length >= MIN_PREFIX_LENGTH);
  const nameWords = words(`${entry.name} ${entry.slug}`);
  let nameRank = 0;
  if ([squash(entry.name), squash(entry.slug)].some((name) => named.has(name))) nameRank = 1000;
  else if (longWords.some((word) => nameWords.includes(word))) nameRank = 200;
  else if (longWords.some((word) => nameWords.some((name) => name.startsWith(word))))
    nameRank = 100;

  let descMatches = 0;
  if (entry.description) {
    const descWords = words(entry.description);
    const capabilityWords = new Set(longWords.filter((word) => !DESCRIPTION_STOP_WORDS.has(word)));
    for (const word of capabilityWords) {
      if (
        descWords.some(
          (candidate) =>
            candidate.startsWith(word) ||
            (candidate.length >= MIN_PREFIX_LENGTH && word.startsWith(candidate)),
        )
      ) {
        descMatches += 1;
      }
    }
  }
  return nameRank + Math.min(descMatches, 99);
}

/** An app several catalogs list counts once, as connected when any of them connected it. */
function dedupe(entries: ConnectorCatalogItem[]): ConnectorCatalogItem[] {
  const byName = new Map<string, ConnectorCatalogItem>();
  for (const entry of entries) {
    const key = squash(entry.name);
    const seen = byName.get(key);
    if (!seen || (entry.connected && !seen.connected)) {
      byName.set(key, { ...entry, description: entry.description ?? seen?.description });
    } else if (!seen.description && entry.description) {
      byName.set(key, { ...seen, description: entry.description });
    }
  }
  return [...byName.values()];
}

function appDescription(entry: ConnectorCatalogItem): string {
  const status = entry.connected ? "Connected." : "An app the user can connect.";
  const summary = entry.description?.replace(/\s+/g, " ").trim();
  if (!summary) return status;
  const brief =
    summary.length > MAX_APP_DESCRIPTION_LENGTH
      ? `${summary.slice(0, MAX_APP_DESCRIPTION_LENGTH - 1).trimEnd()}…`
      : summary;
  return `${status} ${brief}`;
}

function appHit(entry: ConnectorCatalogItem): ToolSearchHit {
  return {
    id: entry.slug,
    name: entry.name,
    description: appDescription(entry),
    next: "connect_app",
  };
}
