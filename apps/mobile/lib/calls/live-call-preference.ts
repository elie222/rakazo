import { bestEffort } from "@rakazo/logging/best-effort";
import * as SecureStore from "expo-secure-store";

const key = "rakazo.live-call-connection";
const listeners = new Set<() => void>();
let revision = 0;
let pending: Promise<void> | undefined;
let writes: Promise<unknown> = Promise.resolve();

/** Each server and effective account/Space/connection needs its own explicit choice. */
export async function loadLiveCallChoice(apiBase: string): Promise<string | null> {
  try {
    while (pending) await pending;
    const seen = revision;
    const raw = await SecureStore.getItemAsync(key);
    if (seen !== revision) return null;
    const saved: unknown = raw ? JSON.parse(raw) : null;
    if (!Array.isArray(saved) || saved[0] !== apiBase || typeof saved[1] !== "string") return null;
    return saved[1];
  } catch {
    return null;
  }
}

export async function saveLiveCallChoice(
  apiBase: string,
  connection: string | null,
): Promise<void> {
  // A pending call setup must stop even if writing the revocation fails.
  revision += 1;
  for (const listener of listeners) listener();
  const saved = writes.then(async () => {
    if (connection) await SecureStore.setItemAsync(key, JSON.stringify([apiBase, connection]));
    else await SecureStore.deleteItemAsync(key);
  });
  writes = bestEffort("Save Live call preference", saved);
  pending = saved;
  try {
    await saved;
  } finally {
    if (pending === saved) pending = undefined;
  }
}

export function liveCallChoiceRevision(): number {
  return revision;
}

export function subscribeLiveCallChoice(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
