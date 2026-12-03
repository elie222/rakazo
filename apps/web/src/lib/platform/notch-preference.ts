import { createStoredPreference } from "../preferences/stored-preference";

/** Device-local and off until chosen, so an update never adds a window the user did not ask for. */
export const notchPreference = createStoredPreference({
  key: "rakazo.showNotch",
  parse: (raw) => raw?.trim().toLowerCase() === "on",
  serialize: (enabled) => (enabled ? "on" : "off"),
});
