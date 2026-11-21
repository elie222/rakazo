import { createStoredPreference } from "./stored-preference";

export const COMPUTER_LOAD_STORAGE_KEY = "rakazo.showComputerLoad";

/** Shown unless the person saved "off": the load is already visible today, so it stays on by default. */
export function normalizeComputerLoadVisible(raw: string | null | undefined): boolean {
  return raw?.trim().toLowerCase() !== "off";
}

export const computerLoadPreference = createStoredPreference({
  key: COMPUTER_LOAD_STORAGE_KEY,
  parse: normalizeComputerLoadVisible,
  serialize: (visible) => (visible ? "on" : "off"),
});
