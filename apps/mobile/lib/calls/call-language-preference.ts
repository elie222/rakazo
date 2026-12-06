import { t } from "@lingui/core/macro";
import { callAutoLanguagePreference } from "@rakazo/core";
import * as SecureStore from "expo-secure-store";

export async function loadCallAutoLanguage(): Promise<boolean> {
  const { key, parse } = callAutoLanguagePreference;
  return parse(await SecureStore.getItemAsync(key));
}

const listeners = new Set<(enabled: boolean) => void>();
let choices = 0;

/** Counts the saved choices, so a call set up from an earlier read can tell it is stale. */
export function callAutoLanguageChoices(): number {
  return choices;
}

export async function saveCallAutoLanguage(enabled: boolean): Promise<void> {
  const { key, serialize } = callAutoLanguagePreference;
  const value = serialize(enabled);
  if (value !== null) await SecureStore.setItemAsync(key, value);
  else await SecureStore.deleteItemAsync(key);
  choices += 1;
  for (const listener of listeners) listener(enabled);
}

/** Hears each saved choice, so a call under way can take it up. */
export function subscribeCallAutoLanguage(listener: (enabled: boolean) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function autoLanguageNeedsTranscription(): string {
  return t`Connect a voice provider that transcribes, or turn off automatic language detection in Voice settings.`;
}
