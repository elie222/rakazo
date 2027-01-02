import { createStoredPreference } from "../preferences/stored-preference";

/** Whether hold-to-talk records for the voice provider instead of using the browser's recognizer. */
export const providerDictation = createStoredPreference({
  key: "rakazo.provider-dictation",
  parse: (value) => value === "1",
  serialize: (enabled: boolean) => (enabled ? "1" : null),
});
