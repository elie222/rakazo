export interface VoiceSelectorEntry {
  id: string;
  name: string;
  language?: string | null;
}

export interface FilterVoicesOptions {
  /** Optional language tag filter (for example `"en"` or `"en-US"`). `"all"` / blank disables filtering. */
  language?: string | null;
  /** Optional multi-character search query matched case-insensitively against voice names. */
  query?: string | null;
  /** Optional favorite voice IDs pinned before the remaining alphabetically sorted voices. */
  favoriteIds?: ReadonlySet<string> | readonly string[];
}

function normalizeLanguage(language: string | null | undefined): string {
  return (language ?? "").trim().toLowerCase().replace(/_/g, "-");
}

function matchesLanguage(entryLang: string | null | undefined, filterLang: string): boolean {
  if (!filterLang || filterLang === "all") return true;
  const candidate = normalizeLanguage(entryLang);
  if (!candidate) return false;
  return candidate === filterLang || candidate.startsWith(`${filterLang}-`);
}

/**
 * Extract sorted unique normalized language tags present in a voice catalog.
 */
export function listVoiceLanguages(voices: readonly VoiceSelectorEntry[]): string[] {
  const seen = new Set<string>();
  for (const voice of voices) {
    const lang = normalizeLanguage(voice.language);
    if (lang) seen.add(lang);
  }
  return [...seen].sort((a, b) => a.localeCompare(b));
}

/**
 * Filter voices by language and multi-character query, then sort favorites first
 * followed by deterministic alphabetical order (`A -> Z`).
 */
export function filterAndSortVoices<T extends VoiceSelectorEntry>(
  voices: readonly T[],
  options: FilterVoicesOptions = {},
): T[] {
  const filterLang = normalizeLanguage(options.language);
  const query = (options.query ?? "").trim().toLowerCase();
  const favorites =
    options.favoriteIds instanceof Set ? options.favoriteIds : new Set(options.favoriteIds ?? []);

  return voices
    .filter((voice) => {
      if (!matchesLanguage(voice.language, filterLang)) return false;
      if (query && !voice.name.toLowerCase().includes(query)) return false;
      return true;
    })
    .sort((a, b) => {
      const aFav = favorites.has(a.id) ? 0 : 1;
      const bFav = favorites.has(b.id) ? 0 : 1;
      if (aFav !== bFav) return aFav - bFav;
      const byName = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      if (byName !== 0) return byName;
      return a.id.localeCompare(b.id);
    });
}

/**
 * Find the best multi-character typeahead match in a voice list.
 * Prefers prefix matches over substring matches.
 */
export function findVoiceTypeaheadMatch<T extends VoiceSelectorEntry>(
  voices: readonly T[],
  query: string,
): T | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return null;

  const prefixMatch = voices.find((voice) => voice.name.toLowerCase().startsWith(needle));
  if (prefixMatch) return prefixMatch;
  return voices.find((voice) => voice.name.toLowerCase().includes(needle)) ?? null;
}
