import { ByokIntervalSchema, ByokTierSchema } from "@rakazo/contracts";

export function readPlanSelection(params: URLSearchParams) {
  return {
    initialTier: ByokTierSchema.safeParse(params.get("plans")).data,
    initialInterval: params.has("plans")
      ? ByokIntervalSchema.safeParse(params.get("interval")).data
      : undefined,
  };
}

export function linkedPlanSearch(search: string): string {
  const { initialTier, initialInterval } = readPlanSelection(new URLSearchParams(search));
  if (!initialTier) return "";
  const params = new URLSearchParams({ plans: initialTier });
  if (initialInterval) params.set("interval", initialInterval);
  return `?${params}`;
}
