import { callAutoLanguagePreference } from "@rakazo/core";
import { createStoredPreference } from "../preferences/stored-preference";

export const callAutoLanguage = createStoredPreference(callAutoLanguagePreference);

/** The selected call model on this device. A different connection requires a fresh choice. */
export const conversationModel = createStoredPreference({
  key: "rakazo.call-conversation-model",
  parse: (value: string | null) => value,
  serialize: (value: string | null) => value,
});
