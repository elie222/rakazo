import type { ChatModelChoice } from "./model-providers.js";

const MAX_VISIBLE_MODELS_PER_SECTION = 4;
const MAX_VISIBLE_VENDOR_SECTIONS = 6;

const FEATURED_MAKER_ORDER = [
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "xai",
  "moonshot",
  "qwen",
  "meta",
  "mistral",
  "minimax",
] as const;

const VENDOR_MAKER_ALIASES: Record<string, string> = {
  anthropic: "anthropic",
  claude: "anthropic",
  openai: "openai",
  google: "google",
  gemini: "google",
  deepseek: "deepseek",
  xai: "xai",
  spacexsi: "xai",
  grok: "xai",
  moonshot: "moonshot",
  moonshotai: "moonshot",
  kimi: "moonshot",
  qwen: "qwen",
  meta: "meta",
  metallama: "meta",
  mistral: "mistral",
  mistralai: "mistral",
  minimax: "minimax",
};

const RELEASE_TAGS = new Set(["latest", "preview", "exp"]);
const ROUTING_TAGS = new Set([
  "free",
  "extended",
  "exacto",
  "thinking",
  "nitro",
  "floor",
  "online",
]);
const SPECIALIZED_MODEL_WORDS = new Set([
  "healthcare",
  "safeguard",
  "customtools",
  "contributor",
  "cyber",
  "robotics",
  "image",
  "research",
]);

type ModelRelease = {
  family: string;
  version: number[];
  tagged: boolean;
  specialized: boolean;
  date: number[];
};

function parseModelRelease(rawId: string) {
  const id = rawId.toLowerCase();
  const tilde = id.startsWith("~");
  const normalized = tilde ? id.slice(1) : id;
  // A vendor path (`anthropic/`) and a local tag (`:8b-instruct-q4_0`) name different models
  // rather than releases, so they stay whole in the family. Routing tags (`:free`, `:nitro`)
  // are variants of the same model and collapse under it.
  const vendor = normalized.slice(0, normalized.lastIndexOf("/") + 1);
  const [name = "", rawTag] = normalized.slice(vendor.length).split(/:(.*)/s);
  const isRoutingTag = Boolean(rawTag && ROUTING_TAGS.has(rawTag));
  const tag = isRoutingTag ? "" : (rawTag ?? "");
  const words: string[] = [];
  const version: number[] = [];
  const date: number[] = [];
  let tagged = tilde || isRoutingTag;
  const parts = name.match(/\d+(?:\.\d+)?[a-z][a-z\d]*|[a-z]+|\d+/g) ?? [];
  let wordAfterVersion = false;
  for (const [index, part] of parts.entries()) {
    if (!/^\d+$/.test(part)) {
      if (RELEASE_TAGS.has(part)) tagged = true;
      else words.push(part);
      if (version.length) wordAfterVersion = true;
    } else if (
      // A date: `20250929`, `1106`, `001`, or numbers after a word that follows the version. A
      // bare `0` is a version part, as in `2.0`.
      date.length ||
      part.length >= 4 ||
      /^0\d/.test(part) ||
      wordAfterVersion ||
      // A month before a closing year (`08-2024`), not a version before `2025-08-07`.
      (/^20\d\d$/.test(parts[index + 1] ?? "") && !/^\d+$/.test(parts[index + 2] ?? ""))
    ) {
      date.push(Number(part));
    } else version.push(Number(part));
  }
  const specialized = words.some((word) => SPECIALIZED_MODEL_WORDS.has(word));
  return {
    vendor,
    words,
    tag,
    version,
    tagged,
    specialized,
    // A year leads, so `12-2023` sorts before `08-2024`.
    date: [...date.filter(isYear), ...date.filter((part) => !isYear(part))],
  };
}

/**
 * Reads a model id as its vendor path, words, sizes (`120b`, `0.5b`, `4o`), a version, a date and
 * a local tag:
 * `claude-sonnet-4-5-20250929` is family `claude-sonnet`, version 4.5, dated 20250929.
 */
function modelRelease(choice: ChatModelChoice): ModelRelease {
  const parsed = parseModelRelease(choice.modelId ?? "");
  return {
    family: `${choice.provider ?? ""}:${choice.providerLabel ?? ""}:${parsed.vendor}${parsed.words.join("-")}:${parsed.tag}`,
    version: parsed.version,
    tagged: parsed.tagged,
    specialized: parsed.specialized,
    date: parsed.date,
  };
}

function isYear(part: number): boolean {
  return part >= 1990 && part <= 2099;
}

/**
 * Higher versions first. Within one version a stable id beats a preview, and an undated id (which
 * follows the newest) beats snapshots.
 */
function compareReleases(left: ModelRelease, right: ModelRelease): number {
  return (
    compareNumbers(left.version, right.version) ||
    Number(right.tagged) - Number(left.tagged) ||
    Number(!left.date.length) - Number(!right.date.length) ||
    compareNumbers(left.date, right.date)
  );
}

function compareNumbers(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? -1) - (right[index] ?? -1);
    if (difference) return difference;
  }
  return 0;
}

function sortVersion(id: string): number[] {
  const { version, words } = parseModelRelease(id);
  if (version.length) return version;
  // Models like `gpt-4o` carry their major version with a letter suffix (`4o`), unlike sizes (`120b`).
  const variant = words.find((word) => /^\d{1,2}o$/i.test(word));
  return variant ? [Number(variant.slice(0, -1))] : [];
}

/** Models with a higher version in their id first; the catalog's order otherwise stays. */
export function newestModelsFirst<T extends { id: string }>(models: readonly T[]): T[] {
  const versions = new Map(models.map((model) => [model.id, sortVersion(model.id)]));
  return [...models].sort((left, right) => {
    const a = versions.get(left.id) ?? [];
    const b = versions.get(right.id) ?? [];
    for (let index = 0; index < Math.max(a.length, b.length); index++) {
      const difference = (b[index] ?? -1) - (a[index] ?? -1);
      if (difference) return difference;
    }
    return 0;
  });
}

/**
 * Splits a section into the newest models to show up front and the rest behind Show more, keeping
 * the section's order. Older versions, auto-update/experimental/specialized variants (when stable
 * general models exist), and models past the per-section cap wait behind Show more. The selected
 * model and a connection's own ordered models stay in view.
 */
export function latestModelChoices<C extends ChatModelChoice>(
  choices: readonly C[],
  selectedKey: string,
  options: { limit?: number } = {},
): { latest: C[]; older: C[] } {
  const limit = options.limit ?? MAX_VISIBLE_MODELS_PER_SECTION;
  const releases = new Map(
    choices.map((choice) => [
      choice,
      choice.preserveModelOrder || !choice.modelId ? null : modelRelease(choice),
    ]),
  );
  const newest = new Map<string, { choice: C; release: ModelRelease }>();
  for (const [choice, release] of releases) {
    if (!release) continue;
    const current = newest.get(release.family);
    if (!current || compareReleases(release, current.release) > 0) {
      newest.set(release.family, { choice, release });
    }
  }
  const hasPrimary = [...newest.values()].some(
    ({ release }) => !release.tagged && !release.specialized,
  );
  const hasSelectedManaged = choices.some(
    (choice) => choice.key === selectedKey && Boolean(releases.get(choice)),
  );
  const maxOther =
    limit === undefined ? Infinity : hasSelectedManaged ? Math.max(0, limit - 1) : limit;
  const latest: C[] = [];
  const older: C[] = [];
  let shownOther = 0;
  for (const [choice, release] of releases) {
    if (!release) {
      latest.push(choice);
      continue;
    }
    const isSelected = choice.key === selectedKey;
    const isNewest = newest.get(release.family)?.choice === choice;
    const isSecondary = hasPrimary && (release.tagged || release.specialized);
    if (isSelected) {
      latest.push(choice);
    } else if (isNewest && !isSecondary && shownOther < maxOther) {
      latest.push(choice);
      shownOther++;
    } else {
      older.push(choice);
    }
  }
  return { latest, older };
}

/**
 * A picker's provider sections with each model's older, experimental, and excess versions held back,
 * unless the section's key is in `expanded`; `collapsed` says the section has more to show.
 */
export function collapseOlderModels<
  S extends { key: string; heading?: string; data: ChatModelChoice[] },
>(
  sections: readonly S[],
  selectedKey: string,
  expanded: ReadonlySet<string>,
  options: { limit?: number } = {},
): (S & { collapsed: boolean })[] {
  return sections.map((section) => {
    const { latest, older } = section.heading
      ? latestModelChoices(section.data, selectedKey, options)
      : { latest: section.data, older: [] };
    const collapsed = older.length > 0 && !expanded.has(section.key);
    return { ...section, data: collapsed ? latest : section.data, collapsed };
  });
}

export function sectionMakerRank(section: {
  heading?: string;
  data: readonly ChatModelChoice[];
}): number {
  const first = section.data[0];
  const vendorPrefix = first?.modelId?.includes("/")
    ? first.modelId.split("/")[0]?.replace(/^~/, "")
    : undefined;
  const trimmedHeading = section.heading?.trimEnd();
  const openParen = trimmedHeading?.endsWith(")") ? trimmedHeading.lastIndexOf("(") : -1;
  const headingVendor =
    trimmedHeading && openParen !== -1
      ? trimmedHeading.slice(0, openParen).trimEnd()
      : trimmedHeading;
  for (const candidate of [vendorPrefix, headingVendor]) {
    if (!candidate) continue;
    const maker = VENDOR_MAKER_ALIASES[candidate.toLowerCase().replace(/[^a-z0-9]/g, "")];
    if (maker) {
      const idx = FEATURED_MAKER_ORDER.indexOf(maker as (typeof FEATURED_MAKER_ORDER)[number]);
      if (idx !== -1) return idx;
    }
  }
  return FEATURED_MAKER_ORDER.length;
}

export function sectionHasPrimaryModel(section: { data: readonly ChatModelChoice[] }): boolean {
  return section.data.some((choice) => {
    if (!choice.modelId || choice.preserveModelOrder) return true;
    const release = parseModelRelease(choice.modelId);
    return !release.tagged && !release.specialized;
  });
}

function aggregatorSectionProvider(section: {
  heading?: string;
  data: readonly ChatModelChoice[];
}): string | undefined {
  if (!section.heading || !section.data.length) return undefined;
  const first = section.data[0];
  if (!first?.provider || first.preserveModelOrder) return undefined;
  // An aggregator section splits one provider across multiple vendor headings ("Vendor (Provider)").
  if (!section.data.every((choice) => choice.provider === first.provider)) return undefined;
  return first.provider;
}

/**
 * When an aggregator (such as OpenRouter) fans out into dozens of vendor sections, orders major
 * makers first and holds the long tail behind one "More providers" row until expanded. Direct
 * providers, custom servers, ungrouped rows, and the section holding the selected model stay visible.
 */
export function collapseVendorSections<
  S extends { key: string; heading?: string; data: ChatModelChoice[] },
>(
  sections: readonly S[],
  selectedKey: string,
  expanded: boolean,
  options: { maxVendorSections?: number } = {},
): { sections: S[]; collapsed: boolean } {
  const maxVendorSections = options.maxVendorSections ?? MAX_VISIBLE_VENDOR_SECTIONS;
  const countsByProvider = new Map<string, number>();
  for (const section of sections) {
    const provider = aggregatorSectionProvider(section);
    if (!provider) continue;
    countsByProvider.set(provider, (countsByProvider.get(provider) ?? 0) + 1);
  }
  const aggregators = new Set(
    [...countsByProvider.entries()]
      .filter(([, count]) => count > maxVendorSections)
      .map(([provider]) => provider),
  );
  if (!aggregators.size) return { sections: [...sections], collapsed: false };

  const ordered: S[] = [];
  const processedAggregators = new Set<string>();
  let collapsed = false;
  for (const section of sections) {
    const provider = aggregatorSectionProvider(section);
    if (!provider || !aggregators.has(provider)) {
      ordered.push(section);
      continue;
    }
    if (processedAggregators.has(provider)) continue;
    processedAggregators.add(provider);
    const group = sections
      .filter((candidate) => aggregatorSectionProvider(candidate) === provider)
      .sort(
        (a, b) =>
          Number(sectionHasPrimaryModel(b)) - Number(sectionHasPrimaryModel(a)) ||
          sectionMakerRank(a) - sectionMakerRank(b),
      );
    if (expanded) {
      ordered.push(...group);
      continue;
    }
    const kept: S[] = [];
    const hidden: S[] = [];
    for (const candidate of group) {
      const hasSelected = candidate.data.some((choice) => choice.key === selectedKey);
      if (hasSelected || kept.length < maxVendorSections) kept.push(candidate);
      else hidden.push(candidate);
    }
    if (hidden.length) collapsed = true;
    ordered.push(...kept);
  }
  return { sections: ordered, collapsed };
}
