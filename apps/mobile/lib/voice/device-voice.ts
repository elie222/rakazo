import { bestEffort } from "@rakazo/logging/best-effort";
import * as SecureStore from "expo-secure-store";

// New key so devices that silently defaulted to on-device voice start off until opted in.
export const DEVICE_VOICE_KEY = "rakazo.device-voice.opt-in";

let lastWrite: Promise<unknown> = Promise.resolve();
let choiceSaving: Promise<unknown> | undefined;
const choiceListeners = new Set<() => void>();

function write(on: boolean): Promise<void> {
  const next = lastWrite.then(() => SecureStore.setItemAsync(DEVICE_VOICE_KEY, on ? "1" : "0"));
  lastWrite = next.catch(() => undefined);
  return next;
}

/** Off until explicitly enabled in Voice settings. */
export async function loadDeviceVoiceEnabled(): Promise<boolean> {
  // A choice still being written must be what this read sees.
  if (choiceSaving) await choiceSaving;
  return (await SecureStore.getItemAsync(DEVICE_VOICE_KEY)) === "1";
}

export function saveDeviceVoiceEnabled(on: boolean): Promise<void> {
  const saved = write(on);
  const settled = lastWrite;
  choiceSaving = settled;
  void settled.then(() => {
    if (choiceSaving === settled) choiceSaving = undefined;
  });
  for (const listener of choiceListeners) {
    void bestEffort(
      "device voice choice listener",
      new Promise<void>((resolve) => resolve(listener())),
    );
  }
  return saved;
}

export function subscribeDeviceVoiceChoice(listener: () => void): () => void {
  choiceListeners.add(listener);
  return () => choiceListeners.delete(listener);
}
