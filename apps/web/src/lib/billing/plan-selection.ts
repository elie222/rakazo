import { ByokIntervalSchema, ByokTierSchema } from "@rakazo/contracts";

export function readPlanSelection(params: URLSearchParams) {
  return {
    initialTier: ByokTierSchema.safeParse(params.get("plans")).data,
    initialInterval: params.has("plans")
      ? ByokIntervalSchema.safeParse(params.get("interval")).data
      : undefined,
  };
}

export function carryPlanSelection(source: URLSearchParams, destination: URLSearchParams) {
  if (!source.has("plans")) return;
  const { initialTier, initialInterval } = readPlanSelection(source);
  destination.set("plans", initialTier ?? "");
  if (initialInterval) destination.set("interval", initialInterval);
}

export function linkedPlanSearch(search: string): string {
  const params = new URLSearchParams();
  carryPlanSelection(new URLSearchParams(search), params);
  return params.get("plans") ? `?${params}` : "";
}
