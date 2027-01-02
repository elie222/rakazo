import {
  OPENAI_COMPATIBLE_PROVIDER_ID,
  providerDisplayName,
  withConnectionName,
} from "@rakazo/contracts";
import {
  collapseOlderModels,
  collapseVendorSections,
  latestModelChoices,
  newestModelsFirst,
  sectionHasPrimaryModel,
  sectionMakerRank,
} from "./model-picker-collapse.js";
import type { ChatModelChoice } from "./model-providers.js";
import { groupModelChoices } from "./model-providers.js";

const VENDOR_SLUG_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  deepseek: "DeepSeek",
  "x-ai": "xAI",
  xai: "xAI",
  moonshotai: "MoonshotAI",
  moonshot: "MoonshotAI",
  qwen: "Qwen",
  "meta-llama": "Meta",
  meta: "Meta",
  mistralai: "Mistral",
  mistral: "Mistral",
  minimax: "MiniMax",
  cohere: "Cohere",
  perplexity: "Perplexity",
  nvidia: "NVIDIA",
  amazon: "Amazon",
  microsoft: "Microsoft",
  "z-ai": "Z.AI",
};

function formatVendorSlug(slug: string): string {
  const normalized = slug.toLowerCase();
  const known = VENDOR_SLUG_LABELS[normalized];
  if (known) return known;
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => (part[0] ? part[0].toUpperCase() + part.slice(1) : part))
    .join(" ");
}

/**
 * Whether a choice comes from a multi-vendor model router (such as OpenRouter or Concentrate AI)
 * whose catalog should sit behind a drill-down row instead of flooding the top-level list.
 */
export function isRouterChoice(choice: ChatModelChoice): boolean {
  if (choice.modelRouter !== undefined) return choice.modelRouter;
  if (!choice.modelId) return false;
  if (choice.provider === "openrouter") return true;
  if (
    choice.provider === OPENAI_COMPATIBLE_PROVIDER_ID &&
    choice.providerLabel?.toLowerCase().includes("concentrate")
  ) {
    return true;
  }
  return false;
}

export type ModelPickerPath = {
  router?: string;
  vendor?: string;
};

export type ModelPickerDrillRow = {
  key: string;
  label: string;
  markSource: Pick<ChatModelChoice, "provider" | "modelId" | "modelLabel" | "providerLabel">;
  /** Short name of the selected model when it lives inside this router or vendor. */
  selectedLabel?: string;
  nextPath: ModelPickerPath;
};

type ModelPickerSection = {
  key: string;
  heading?: string;
  data: ChatModelChoice[];
  collapsed: boolean;
};

type ModelPickerView = {
  /** Header title when drilled in; undefined at the picker's starting level. */
  title?: string;
  /** Path to step back to; undefined when at the picker's starting level. */
  parentPath?: ModelPickerPath;
  sections: ModelPickerSection[];
  drillRows: ModelPickerDrillRow[];
  hasMoreProviders: boolean;
};

function routerChoiceVendor(choice: ChatModelChoice): { vendor?: string; title: string } {
  const colon = choice.modelLabel?.match(/^([^:]+): (.+)$/);
  if (colon?.[1] && colon[2]) {
    return { vendor: colon[1].trim(), title: choice.title ?? colon[2].trim() };
  }
  const slashIndex = choice.modelId?.indexOf("/") ?? -1;
  if (choice.modelId && slashIndex > 0) {
    const rawSlug = choice.modelId.slice(0, slashIndex).replace(/^~/, "").trim();
    const rest = choice.modelId.slice(slashIndex + 1);
    const hasCustomLabel = Boolean(choice.modelLabel && choice.modelLabel !== choice.modelId);
    return {
      vendor: rawSlug ? formatVendorSlug(rawSlug) : undefined,
      title: choice.title ?? (hasCustomLabel ? choice.modelLabel! : rest),
    };
  }
  return { vendor: undefined, title: choice.title ?? choice.modelLabel ?? choice.label };
}

function shortSelectedTitle(
  choices: readonly ChatModelChoice[],
  selectedKey: string,
): string | undefined {
  if (!selectedKey) return undefined;
  const match = choices.find((choice) => choice.key === selectedKey);
  if (!match) return undefined;
  return routerChoiceVendor(match).title;
}

function sortSectionData(choices: readonly ChatModelChoice[]): ChatModelChoice[] {
  const own = choices.filter((choice) => choice.preserveModelOrder);
  const others = newestModelsFirst(
    choices
      .filter((choice) => !choice.preserveModelOrder)
      .map((choice) => ({ id: choice.modelId ?? "", choice })),
  ).map((entry) => entry.choice);
  return [...others, ...own];
}

function collapseSectionData(
  sectionKey: string,
  data: ChatModelChoice[],
  selectedKey: string,
  expanded: ReadonlySet<string>,
  latestOnly: boolean,
): { data: ChatModelChoice[]; collapsed: boolean } {
  if (!latestOnly) return { data, collapsed: false };
  const { latest, older } = latestModelChoices(data, selectedKey);
  const collapsed = older.length > 0 && !expanded.has(sectionKey);
  return { data: collapsed ? latest : data, collapsed };
}

function stripSingleProviderHeading(
  heading: string | undefined,
  singleProviderLabel: string | undefined,
): string | undefined {
  if (!singleProviderLabel || !heading) return heading;
  if (heading === singleProviderLabel) return undefined;
  const suffix = withConnectionName("", singleProviderLabel);
  if (heading.endsWith(suffix)) return heading.slice(0, -suffix.length);
  return heading;
}

/**
 * Builds the current level of a model picker, shared by web and mobile:
 * - Direct providers show their models inline (with older models behind Show more).
 * - Multi-vendor model routers (OpenRouter, Concentrate AI) sit behind drill-down rows:
 *   root -> router -> vendor -> models (skipping the vendor level when a router has <= 1 vendor).
 * - Searching flattens and matches models directly within the current scope.
 */
export function buildModelPickerView(
  choices: readonly ChatModelChoice[],
  options: {
    selectedKey: string;
    path: ModelPickerPath;
    searching: boolean;
    latestOnly?: boolean;
    expanded: ReadonlySet<string>;
    showAllProviders?: boolean;
    /** Set by single-provider pickers (e.g. a connection's own default model picker). */
    singleProviderLabel?: string;
  },
): ModelPickerView {
  const {
    selectedKey,
    path,
    searching,
    latestOnly = true,
    expanded,
    showAllProviders = false,
    singleProviderLabel,
  } = options;

  const directChoices: ChatModelChoice[] = [];
  const routerMap = new Map<
    string,
    { key: string; label: string; provider?: string; choices: ChatModelChoice[] }
  >();

  for (const choice of choices) {
    if (!isRouterChoice(choice)) {
      directChoices.push(choice);
      continue;
    }
    const label =
      choice.providerLabel ||
      (choice.provider ? providerDisplayName({ provider: choice.provider }) : "") ||
      choice.label;
    const key = `router:${choice.provider ?? ""}:${label}`;
    let group = routerMap.get(key);
    if (!group) {
      group = { key, label, provider: choice.provider, choices: [] };
      routerMap.set(key, group);
    }
    group.choices.push(choice);
  }

  const routerGroups = [...routerMap.values()];
  // A single-provider picker for a router starts directly inside that router.
  const autoEnteredRouter =
    singleProviderLabel && directChoices.length === 0 && routerGroups.length === 1
      ? routerGroups[0]
      : undefined;
  const effectivePath: ModelPickerPath =
    autoEnteredRouter && !path.router ? { router: autoEnteredRouter.key } : path;

  const activeRouter = effectivePath.router ? routerMap.get(effectivePath.router) : undefined;
  const isAtBaseRouter = Boolean(
    autoEnteredRouter && activeRouter && activeRouter.key === autoEnteredRouter.key,
  );

  const buildVendors = (routerChoices: readonly ChatModelChoice[]) => {
    const byVendor = new Map<string, { key: string; label: string; choices: ChatModelChoice[] }>();
    const ungrouped: ChatModelChoice[] = [];
    for (const choice of routerChoices) {
      const { vendor, title } = routerChoiceVendor(choice);
      const titled = { ...choice, title };
      if (!vendor) {
        ungrouped.push(titled);
        continue;
      }
      const key = `vendor:${vendor.toLowerCase()}`;
      let group = byVendor.get(key);
      if (!group) {
        group = { key, label: vendor, choices: [] };
        byVendor.set(key, group);
      }
      group.choices.push(titled);
    }
    const vendors = [...byVendor.values()]
      .map((group) => ({ ...group, choices: sortSectionData(group.choices) }))
      .sort(
        (a, b) =>
          Number(sectionHasPrimaryModel({ data: b.choices })) -
            Number(sectionHasPrimaryModel({ data: a.choices })) ||
          sectionMakerRank({ heading: a.label, data: a.choices }) -
            sectionMakerRank({ heading: b.label, data: b.choices }) ||
          a.label.localeCompare(b.label, undefined, { sensitivity: "base" }),
      );
    return { vendors, ungrouped: sortSectionData(ungrouped) };
  };

  if (activeRouter) {
    const { vendors, ungrouped } = buildVendors(activeRouter.choices);
    const activeVendor = effectivePath.vendor
      ? vendors.find((vendor) => vendor.key === effectivePath.vendor)
      : undefined;

    if (searching) {
      const scoped = activeVendor ? activeVendor.choices : activeRouter.choices;
      const grouped = groupModelChoices(scoped, "").map((section) => ({
        ...section,
        heading: activeVendor
          ? undefined
          : stripSingleProviderHeading(section.heading, activeRouter.label),
        collapsed: false,
      }));
      return {
        title: activeVendor ? activeVendor.label : isAtBaseRouter ? undefined : activeRouter.label,
        parentPath: activeVendor ? { router: activeRouter.key } : isAtBaseRouter ? undefined : {},
        sections: grouped,
        drillRows: [],
        hasMoreProviders: false,
      };
    }

    if (activeVendor) {
      const sectionKey = `${activeRouter.key}:${activeVendor.key}`;
      const { data, collapsed } = collapseSectionData(
        sectionKey,
        activeVendor.choices,
        selectedKey,
        expanded,
        latestOnly,
      );
      return {
        title: activeVendor.label,
        parentPath: { router: activeRouter.key },
        sections: [{ key: sectionKey, heading: undefined, data, collapsed }],
        drillRows: [],
        hasMoreProviders: false,
      };
    }

    // Multiple vendors inside this router: show one drill-down row per vendor.
    if (vendors.length > 1) {
      const drillRows: ModelPickerDrillRow[] = vendors.map((vendor) => ({
        key: `${activeRouter.key}:${vendor.key}`,
        label: vendor.label,
        markSource: vendor.choices[0]!,
        selectedLabel: shortSelectedTitle(vendor.choices, selectedKey),
        nextPath: { router: activeRouter.key, vendor: vendor.key },
      }));
      const sections: ModelPickerSection[] = ungrouped.length
        ? [
            {
              key: `${activeRouter.key}:ungrouped`,
              heading: undefined,
              ...collapseSectionData(
                `${activeRouter.key}:ungrouped`,
                ungrouped,
                selectedKey,
                expanded,
                latestOnly,
              ),
            },
          ]
        : [];
      return {
        title: isAtBaseRouter ? undefined : activeRouter.label,
        parentPath: isAtBaseRouter ? undefined : {},
        sections,
        drillRows,
        hasMoreProviders: false,
      };
    }

    // Zero or one vendor: show the router's models directly without an extra tap.
    const flatChoices = vendors.length === 1 ? [...vendors[0]!.choices, ...ungrouped] : ungrouped;
    const sectionKey = `${activeRouter.key}:models`;
    const { data, collapsed } = collapseSectionData(
      sectionKey,
      flatChoices,
      selectedKey,
      expanded,
      latestOnly,
    );
    return {
      title: isAtBaseRouter ? undefined : activeRouter.label,
      parentPath: isAtBaseRouter ? undefined : {},
      sections: [{ key: sectionKey, heading: undefined, data, collapsed }],
      drillRows: [],
      hasMoreProviders: false,
    };
  }

  // Root level
  if (searching) {
    const grouped = groupModelChoices(choices, "").map((section) => ({
      ...section,
      heading: stripSingleProviderHeading(section.heading, singleProviderLabel),
      collapsed: false,
    }));
    return {
      sections: grouped,
      drillRows: [],
      hasMoreProviders: false,
    };
  }

  const groupedDirect = groupModelChoices(directChoices, "");
  const vendorSections = latestOnly
    ? collapseVendorSections(groupedDirect, selectedKey, showAllProviders)
    : { sections: groupedDirect, collapsed: false };
  const directSections: ModelPickerSection[] = (
    latestOnly
      ? collapseOlderModels(vendorSections.sections, selectedKey, expanded)
      : vendorSections.sections.map((section) => ({ ...section, collapsed: false }))
  ).map((section) => ({
    ...section,
    heading: stripSingleProviderHeading(section.heading, singleProviderLabel),
  }));

  const drillRows: ModelPickerDrillRow[] = routerGroups.map((router) => ({
    key: router.key,
    label: router.label,
    markSource: { provider: router.provider, providerLabel: router.label },
    selectedLabel: shortSelectedTitle(router.choices, selectedKey),
    nextPath: { router: router.key },
  }));

  return {
    sections: directSections,
    drillRows,
    hasMoreProviders: vendorSections.collapsed,
  };
}
