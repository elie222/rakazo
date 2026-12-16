import type {
  ModelCatalogEntry,
  ModelCredential,
  RpcOutput,
  UsageBreakdown,
  UsageBreakdownBot,
  UsageFigure,
} from "@rakazo/contracts";
import {
  compatibleModelLabel,
  distinctModelLabels,
  visibleModelLabel,
} from "@rakazo/contracts/model-backups";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts/model-connections";
import { canonicalPiProviderId } from "@rakazo/contracts/model-provider";

type ModelIdentity = UsageBreakdown["modelOptions"][number];
type CatalogName = Pick<ModelCatalogEntry, "provider" | "id" | "label" | "providerName">;

export const usageModelKey = ({ provider, model }: ModelIdentity) =>
  JSON.stringify([provider, model]);

/** Usage aggregates by provider and ID, so a name must agree across serving connections. */
export function customUsageNames(credentials: readonly ModelCredential[] = []) {
  const names = new Map<string, string>();
  for (const credential of credentials) {
    if (credential.provider !== OPENAI_COMPATIBLE_PROVIDER_ID) continue;
    const originals = { ...credential.modelLabels, ...credential.originalModelNames };
    for (const model of [credential.modelId, ...(credential.enabledModelIds ?? [])]) {
      if (!model || model === credential.displayOnlyModelId) continue;
      const name = compatibleModelLabel(originals, model);
      names.set(model, names.has(model) && names.get(model) !== name ? model : name);
    }
  }
  const ids = [...names.keys()];
  const labels = distinctModelLabels(
    ids,
    Object.fromEntries([...names].filter(([id, name]) => name !== id)),
  );
  return new Map(
    ids.map((model) => [
      usageModelKey({ provider: OPENAI_COMPATIBLE_PROVIDER_ID, model }),
      compatibleModelLabel(labels, model),
    ]),
  );
}

export function usageModelCatalog(
  chat: readonly CatalogName[] | undefined,
  media: RpcOutput<"models/media"> | undefined,
): CatalogName[] {
  // Image and video models have their own catalog.
  return [
    ...(chat ?? []),
    ...(media ? [...media.image.options, ...media.video.options] : []).map((option) => ({
      provider: option.provider,
      id: option.modelId,
      label: option.label,
    })),
  ];
}

export function usageHistoryBars<Point extends { totalTokens: number | null }>(
  points: readonly Point[],
) {
  const maximum = points.reduce((max, point) => Math.max(max, point.totalTokens ?? 0), 1);
  return points.map((point) => {
    const tokens = point.totalTokens;
    return {
      ...point,
      unknownTokens: tokens == null,
      barHeight:
        tokens == null ? 100 : tokens === 0 ? 0 : Math.max(4, Math.round((tokens / maximum) * 100)),
    };
  });
}

export function formatUsageCost(usd: Intl.NumberFormat, value: number, partial = false) {
  if (partial) return `${usd.format(value)}+`;
  return value > 0 && value < 0.01 ? `<${usd.format(0.01)}` : usd.format(value);
}

export function usageFormatters(locale: string, overTimeUnit: UsageBreakdown["overTimeUnit"]) {
  const counts = new Intl.NumberFormat(locale);
  const usd = new Intl.NumberFormat(locale, { style: "currency", currency: "USD" });
  const dates = new Intl.DateTimeFormat(
    locale,
    overTimeUnit === "month"
      ? { month: "short", year: "numeric", timeZone: "UTC" }
      : { month: "short", day: "numeric", timeZone: "UTC" },
  );
  const count = (value: number | null | undefined) => (value == null ? "—" : counts.format(value));
  return {
    count,
    /** One figure of a usage row, with a `+` when some of its calls did not report it. */
    figure: (
      row:
        | ({ partial?: UsageFigure[]; tokensPartial?: boolean } & Partial<
            Record<UsageFigure, number | null>
          >)
        | undefined,
      key: UsageFigure,
    ) => {
      const value = row?.[key];
      if (value == null) return "—";
      // compat-shim(after v0.30.0): older servers only flag the headline token count.
      const partial = row?.partial?.includes(key) ?? (key === "totalTokens" && row?.tokensPartial);
      if (key === "costUsd") return formatUsageCost(usd, value, partial);
      return partial ? `${count(value)}+` : count(value);
    },
    date: (value: string) => dates.format(new Date(`${value}T00:00:00Z`)),
  };
}

export function usageBotLabel(
  bot: Pick<UsageBreakdownBot, "name" | "deleted">,
  deletedBot: string,
  deletedName: (name: string) => string,
): string {
  if (!bot.name) return deletedBot;
  return bot.deleted ? deletedName(bot.name) : bot.name;
}

export function usageModelLabels(
  models: ModelIdentity[],
  catalog: readonly CatalogName[],
  fallbackLabel: string,
  customNames: ReadonlyMap<string, string> | undefined,
  allModelsLabel: string,
) {
  const catalogModels = new Map<string, CatalogName>();
  const providerNames = new Map<string, string>();
  for (const entry of catalog) {
    const provider = canonicalPiProviderId(entry.provider);
    const key = usageModelKey({ provider, model: entry.id });
    if (!catalogModels.has(key)) catalogModels.set(key, entry);
    if (entry.providerName && !providerNames.has(provider)) {
      providerNames.set(provider, entry.providerName);
    }
  }
  const labelsFor = ({ provider, model }: ModelIdentity) => {
    const canonical = canonicalPiProviderId(provider);
    const key = usageModelKey({ provider: canonical, model });
    const entry = catalogModels.get(key);
    return {
      modelLabel: customNames?.get(key) ?? entry?.label ?? fallbackLabel,
      providerLabel: entry?.providerName ?? providerNames.get(canonical),
    };
  };
  const names = models.map((model) => ({ key: usageModelKey(model), ...labelsFor(model) }));
  const labelCounts = new Map<string, number>();
  for (const model of names) {
    labelCounts.set(model.modelLabel, (labelCounts.get(model.modelLabel) ?? 0) + 1);
  }
  const candidates = names.map((model) => {
    const sharedName = (labelCounts.get(model.modelLabel) ?? 0) > 1;
    return {
      key: model.key,
      label:
        sharedName && model.providerLabel
          ? `${model.modelLabel} (${model.providerLabel})`
          : model.modelLabel,
      providerLabel: sharedName ? undefined : model.providerLabel,
    };
  });
  // Reserve the reset option alongside model names as displayed in the filter.
  const titles = new Set(candidates.map((model) => visibleModelLabel(model.label)));
  const needsReferences =
    titles.size < candidates.length || titles.has(visibleModelLabel(allModelsLabel));
  const references = new Map(
    candidates
      .map((model) => model.key)
      .sort()
      .map((key, index) => [key, index + 1]),
  );
  const options = candidates.map((model) => ({
    ...model,
    label: needsReferences ? `${references.get(model.key)}. ${model.label}` : model.label,
  }));
  return { options, byKey: new Map(options.map((model) => [model.key, model])), labelsFor };
}
