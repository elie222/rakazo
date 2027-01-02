import { localTranscriptionPreference, localTranscriptionPromptedPreference } from "@rakazo/core";
import * as SecureStore from "expo-secure-store";

export async function loadTinyAsrEnabled(): Promise<boolean> {
  const { key, parse } = localTranscriptionPreference;
  try {
    return parse(await SecureStore.getItemAsync(key)) === "tinyasr";
  } catch {
    return false;
  }
}

export async function saveTinyAsrEnabled(enabled: boolean): Promise<void> {
  const { key, serialize } = localTranscriptionPreference;
  const value = serialize(enabled ? "tinyasr" : "system");
  if (value !== null) await SecureStore.setItemAsync(key, value);
  else await SecureStore.deleteItemAsync(key);
}

export async function loadTinyAsrPrompted(): Promise<boolean> {
  const { key, parse } = localTranscriptionPromptedPreference;
  try {
    return parse(await SecureStore.getItemAsync(key));
  } catch {
    return false;
  }
}

export async function saveTinyAsrPrompted(prompted: boolean): Promise<void> {
  const { key, serialize } = localTranscriptionPromptedPreference;
  const value = serialize(prompted);
  if (value !== null) await SecureStore.setItemAsync(key, value);
  else await SecureStore.deleteItemAsync(key);
}
