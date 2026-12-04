import type { SpeechRate } from "@rakazo/core";
import { DEFAULT_SPEECH_RATE, speechRatePreference } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";

let current: SpeechRate = DEFAULT_SPEECH_RATE;
let loading: Promise<SpeechRate> | undefined;
// A speed picked before the saved one loads is the one that counts.
let chosen = false;
let lastWrite: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();

// Native storage loads only when a speed is read or written, as lib/voice loads speech.
let store: Promise<typeof import("expo-secure-store")> | undefined;
function secureStore() {
  store ??= import("expo-secure-store").catch((error: unknown) => {
    // A failed load is not answered for the session; the next read or write tries again.
    store = undefined;
    throw error;
  });
  return store;
}

function notify() {
  for (const listener of listeners) {
    void bestEffort("speech rate listener", new Promise<void>((resolve) => resolve(listener())));
  }
}

/** The speed already known on this device, for a clip that is starting or playing. */
export function speechRate(): SpeechRate {
  return current;
}

/** Reads the saved speed once; later calls answer from memory. */
export function loadSpeechRate(): Promise<SpeechRate> {
  loading ??= secureStore()
    .then((SecureStore) => SecureStore.getItemAsync(speechRatePreference.key))
    .then(
      (saved) => {
        const rate = speechRatePreference.parse(saved);
        if (!chosen && rate !== current) {
          current = rate;
          notify();
        }
        return current;
      },
      () => {
        // SecureStore can be locked after a cold PushKit launch; let a later read try again.
        loading = undefined;
        return current;
      },
    );
  return loading;
}

/** Applies the speed at once; a failed write is logged and only this device's next launch misses it. */
export function saveSpeechRate(rate: SpeechRate): Promise<void> {
  chosen = true;
  current = rate;
  notify();
  const { key, serialize } = speechRatePreference;
  const value = serialize(rate);
  // Writes go in order, so the last speed picked is the one saved.
  const write = lastWrite.then(async () => {
    const SecureStore = await secureStore();
    await (value === null
      ? SecureStore.deleteItemAsync(key)
      : SecureStore.setItemAsync(key, value));
  });
  lastWrite = bestEffort("save speech rate", write);
  return lastWrite;
}

export function subscribeSpeechRate(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
