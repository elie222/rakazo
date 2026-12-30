import { bestEffort } from "@rakazo/logging/best-effort";
import * as SecureStore from "expo-secure-store";
import { rpc } from "../api/api";

// New key so devices that silently defaulted to on-device voice without a provider reset to off.
export const DEVICE_VOICE_KEY = "rakazo.device-voice.opt-in";
const LEGACY_DEVICE_VOICE_KEY = "rakazo.device-voice";

let choices = 0;
let lastWrite: Promise<unknown> = Promise.resolve();
let choiceSaving: Promise<unknown> | undefined;
const choiceListeners = new Set<() => void>();

function write(value: "1" | "0" | "cloud", confirmDevice = false): Promise<void> {
  const next = lastWrite.then(async () => {
    // Previous bundles only recognize "1". Keep the local choice safe even if cleanup fails.
    await SecureStore.setItemAsync(DEVICE_VOICE_KEY, value);
    if (confirmDevice) await SecureStore.deleteItemAsync(LEGACY_DEVICE_VOICE_KEY);
  });
  lastWrite = next.catch(() => undefined);
  return next;
}

/**
 * Off until explicitly enabled in Voice settings. Upgrades preserve a legacy `"1"` choice when a
 * hosted provider is already ready so opted-in local-only replies are never sent offsite; if no
 * provider is ready, the old auto-default resets to off.
 */
export async function loadDeviceVoiceEnabled(): Promise<boolean> {
  // A choice still being written must be what this read sees.
  if (choiceSaving) await choiceSaving;
  const seen = choices;
  const stored = await SecureStore.getItemAsync(DEVICE_VOICE_KEY);
  if (stored) return stored === "1";
  if ((await SecureStore.getItemAsync(LEGACY_DEVICE_VOICE_KEY)) !== "1") return false;
  let ready: boolean;
  try {
    ready = (await rpc("voice/status", { scope: "account" })).ready;
  } catch {
    return choices !== seen ? loadDeviceVoiceEnabled() : true;
  }
  if (choices !== seen) return loadDeviceVoiceEnabled();
  await bestEffort("migrate legacy device voice preference", write(ready ? "1" : "0"));
  return ready;
}

// Older builds copied both automatic and deliberate device choices into the opt-in key.
export async function needsDeviceVoiceConfirmation(): Promise<boolean> {
  if (choiceSaving) await choiceSaving;
  const stored = await SecureStore.getItemAsync(DEVICE_VOICE_KEY);
  if (stored === "cloud") return false;
  return (await SecureStore.getItemAsync(LEGACY_DEVICE_VOICE_KEY)) === "1";
}

export function saveDeviceVoiceEnabled(on: boolean): Promise<void> {
  choices += 1;
  const saved = on ? write("1", true) : write("cloud");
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
