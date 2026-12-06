import { COMPUTER_LOAD_STORAGE_KEY, normalizeComputerLoadVisible } from "@rakazo/core";
import { createStoredPreference } from "./stored-preference";

export { COMPUTER_LOAD_STORAGE_KEY, normalizeComputerLoadVisible };

export const computerLoadPreference = createStoredPreference({
  key: COMPUTER_LOAD_STORAGE_KEY,
  parse: normalizeComputerLoadVisible,
  serialize: (visible) => (visible ? "on" : "off"),
});
