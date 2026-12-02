import type { ModelCatalogEntry, ModelCredential, UsageBreakdown } from "@rakazo/contracts";
import {
  canonicalPiProviderId,
  connectionDisplayName,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "@rakazo/contracts";

type ModelIdentity = UsageBreakdown["modelOptions"][number];
type CatalogName = Pick<ModelCatalogEntry, "provider" | "id" | "label" | "providerName">;
type Connection = Pick<
  ModelCredential,
  "provider" | "label" | "endpointName" | "modelId" | "enabledModelIds"
>;

export const usageModelKey = ({ provider, model }: ModelIdentity) =>
  JSON.stringify([provider, model]);

/**
 * The member's own name for each compatible model, spelled as the model settings page spells it.
 * A usage row names only a provider and a model, so a shared model id stays with the provider.
 */
function renamedConnectionNames(
  connections: readonly Connection[],
  catalog: readonly CatalogName[],
) {
  const providerName =
    catalog.find((entry) => entry.provider === OPENAI_COMPATIBLE_PROVIDER_ID && entry.providerName)
      ?.providerName ?? OPENAI_COMPATIBLE_PROVIDER_ID;
  const names = new Map<string, string | undefined>();
  for (const connection of connections) {
    if (connection.provider !== OPENAI_COMPATIBLE_PROVIDER_ID) continue;
    // The default label is the provider's own name, so an unrenamed connection adds nothing.
    if (connection.label.trim().toLowerCase() === providerName.toLowerCase()) continue;
    const name = connectionDisplayName(connection, providerName, [providerName]);
    const ids = connection.enabledModelIds ?? (connection.modelId ? [connection.modelId] : []);
    for (const id of ids) {
      const key = usageModelKey({ provider: connection.provider, model: id });
      names.set(key, names.has(key) ? undefined : name);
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
  const renamed = renamedConnectionNames(connections, catalog);
  const labelsFor = ({ provider, model }: ModelIdentity) => {
    const canonical = canonicalPiProviderId(provider);
    const key = usageModelKey({ provider: canonical, model });
    const entry = catalogModels.get(key);
    return {
      modelLabel: entry?.label ?? fallbackLabel ?? model,
      providerLabel: renamed.get(key) ?? entry?.providerName ?? providerNames.get(canonical),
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
