import { createStoredPreference } from "./stored-preference";

export const COMPUTER_LOAD_STORAGE_KEY = "rakazo.showComputerLoad";

/** Hidden unless the person saved "on" (Vincent: off by default). */
export function normalizeComputerLoadVisible(raw: string | null | undefined): boolean {
  return raw?.trim().toLowerCase() === "on";
}

export const computerLoadPreference = createStoredPreference({
  key: COMPUTER_LOAD_STORAGE_KEY,
  parse: normalizeComputerLoadVisible,
  serialize: (visible) => (visible ? "on" : "off"),
});
