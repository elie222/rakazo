import type {
  ModelCatalogEntry,
  ModelCredential,
  RpcOutput,
  UsageBreakdown,
  UsageBreakdownBot,
} from "@rakazo/contracts";
import { connectionDisplayName } from "@rakazo/contracts/model-backups";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts/model-connections";
import { canonicalPiProviderId } from "@rakazo/contracts/model-provider";

type ModelIdentity = UsageBreakdown["modelOptions"][number];
type CatalogName = Pick<ModelCatalogEntry, "provider" | "id" | "label" | "providerName">;
type Connection = Pick<
  ModelCredential,
  "provider" | "label" | "endpointName" | "modelId" | "enabledModelIds"
>;

export const usageModelKey = ({ provider, model }: ModelIdentity) =>
  JSON.stringify([provider, model]);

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

export function usageFormatters(locale: string, overTimeUnit: UsageBreakdown["overTimeUnit"]) {
  const counts = new Intl.NumberFormat(locale);
  const usd = new Intl.NumberFormat(locale, { style: "currency", currency: "USD" });
  const dates = new Intl.DateTimeFormat(
    locale,
    overTimeUnit === "month"
      ? { month: "short", year: "numeric", timeZone: "UTC" }
      : { month: "short", day: "numeric", timeZone: "UTC" },
  );
  return {
    count: (value: number | null | undefined) => (value == null ? "—" : counts.format(value)),
    cost: (value: number | null | undefined) =>
      value == null ? "—" : value > 0 && value < 0.01 ? `<${usd.format(0.01)}` : usd.format(value),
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

/** Usage is grouped by provider and model, so a shared model can only show its provider. */
function compatibleConnectionNames(
  connections: readonly Connection[],
  providerName = OPENAI_COMPATIBLE_PROVIDER_ID,
) {
  const names = new Map<string, string | undefined>();
  for (const connection of connections) {
    if (connection.provider !== OPENAI_COMPATIBLE_PROVIDER_ID) continue;
    const name = connectionDisplayName(connection, providerName);
    const ids = new Set(
      connection.enabledModelIds ?? (connection.modelId ? [connection.modelId] : []),
    );
    for (const id of ids) {
      const key = usageModelKey({ provider: connection.provider, model: id });
      names.set(key, names.has(key) || name === providerName ? undefined : name);
    }
  }
  return names;
}

export function usageModelLabels(
  models: ModelIdentity[],
  catalog: readonly CatalogName[],
  fallbackLabel: string | undefined,
  connections: readonly Connection[] = [],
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
  const connectionNames = compatibleConnectionNames(
    connections,
    providerNames.get(OPENAI_COMPATIBLE_PROVIDER_ID),
  );
  const labelsFor = ({ provider, model }: ModelIdentity) => {
    const canonical = canonicalPiProviderId(provider);
    const key = usageModelKey({ provider: canonical, model });
    const entry = catalogModels.get(key);
    return {
      modelLabel: entry?.label ?? fallbackLabel ?? model,
      providerLabel:
        connectionNames.get(key) ?? entry?.providerName ?? providerNames.get(canonical),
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
  const needsReferences = new Set(candidates.map((model) => model.label)).size < candidates.length;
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
