import { POPULAR_MODEL_PROVIDER_IDS } from "./model-providers.js";

/**
 * A provider's short list to start from: its own recommended model, then the popular providers'
 * recommended models it also carries, as an aggregator does under a vendor path.
 */
export function recommendedModelIds(
  catalog: readonly { provider: string; id: string; recommended?: boolean }[],
  provider: string,
): string[] {
  const own = catalog.filter((entry) => entry.provider === provider);
  const token = (id: string) =>
    (id.split("/").at(-1) ?? id).toLowerCase().replace(/[^a-z0-9]+/g, "");
  const picks = POPULAR_MODEL_PROVIDER_IDS.flatMap((popular) =>
    catalog.filter((entry) => entry.provider === popular && entry.recommended),
  );
  const carried = picks.flatMap((pick) => {
    const match = own.find((entry) => token(entry.id) === token(pick.id));
    return match ? [match] : [];
  });
  return [
    ...new Set([...own.filter((entry) => entry.recommended), ...carried].map((entry) => entry.id)),
  ];
}
