import { createStoredPreference } from "./stored-preference";

export type AppRailLabels = "icons" | "vertical";

const APP_RAIL_LABELS_STORAGE_KEY = "rakazo.appRailLabels";

export function normalizeAppRailLabels(raw: string | null | undefined): AppRailLabels {
  return raw?.trim().toLowerCase() === "vertical" ? "vertical" : "icons";
}

export const appRailLabelsPreference = createStoredPreference<AppRailLabels>({
  key: APP_RAIL_LABELS_STORAGE_KEY,
  parse: normalizeAppRailLabels,
  serialize: normalizeAppRailLabels,
});
