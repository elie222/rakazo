import { createStoredPreference } from "./stored-preference";

/** Keeps the chat open beside the fullscreen computer. Only a saved "on" shows it. */
export const computerChatPreference = createStoredPreference({
  key: "rakazo.computerChat",
  parse: (raw) => raw === "on",
  serialize: (shown) => (shown ? "on" : null),
});
