import * as SecureStore from "expo-secure-store";

/** Persisted Codex-style recency mode for home activity sections. Default off. */
export const ACTIVITY_MODE_KEY = "rakazo.activity-mode";

let cachedActivityMode: boolean | null = null;

/** Synchronous read after `loadActivityMode` has run during startup; null if not loaded yet. */
export function getCachedActivityMode(): boolean | null {
  return cachedActivityMode;
}

export async function loadActivityMode(): Promise<boolean> {
  try {
    const on = (await SecureStore.getItemAsync(ACTIVITY_MODE_KEY)) === "1";
    cachedActivityMode = on;
    return on;
  } catch {
    cachedActivityMode = false;
    return false;
  }
}

export async function saveActivityMode(on: boolean): Promise<void> {
  cachedActivityMode = on;
  try {
    if (on) await SecureStore.setItemAsync(ACTIVITY_MODE_KEY, "1");
    else await SecureStore.deleteItemAsync(ACTIVITY_MODE_KEY);
  } catch {
    // SecureStore unavailable in some test / web hosts.
  }
}
