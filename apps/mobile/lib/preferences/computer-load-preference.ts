import { COMPUTER_LOAD_STORAGE_KEY, normalizeComputerLoadVisible } from "@rakazo/core";
import * as SecureStore from "expo-secure-store";

let memoryVisible: boolean | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function getCachedComputerLoadVisible(): boolean {
  return memoryVisible === true;
}

export async function loadComputerLoadPreference(): Promise<boolean> {
  try {
    const stored = await SecureStore.getItemAsync(COMPUTER_LOAD_STORAGE_KEY);
    memoryVisible = normalizeComputerLoadVisible(stored);
  } catch {
    memoryVisible = memoryVisible ?? false;
  }
  notify();
  return memoryVisible;
}

export async function setComputerLoadPreference(visible: boolean): Promise<boolean> {
  memoryVisible = visible;
  // Paint the switch before SecureStore resolves.
  notify();
  try {
    await SecureStore.setItemAsync(COMPUTER_LOAD_STORAGE_KEY, visible ? "on" : "off");
  } catch {
    // Keep the in-memory preference when SecureStore is unavailable.
  }
  return visible;
}

export function subscribeComputerLoad(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
