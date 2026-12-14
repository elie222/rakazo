import { callAutoLanguagePreference } from "@autobots/core";
import { createStoredPreference } from "../preferences/stored-preference";

export const callAutoLanguage = createStoredPreference(callAutoLanguagePreference);
