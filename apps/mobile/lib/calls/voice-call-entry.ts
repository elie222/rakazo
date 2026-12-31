import { displayName, requestDeadline, withAbort } from "@rakazo/core";
export type VoiceCallStatus = {
  ready: boolean;
  transcribe: boolean;
  realtime?: boolean;
  realtimeOnly?: boolean;
};

export type VoiceCallPlan =
  | { kind: "device"; transcribe: boolean }
  | { kind: "provider"; transcribe: boolean; realtime?: boolean; realtimeOnly?: boolean }
  | { kind: "settings" }
  | { kind: "dictation" };

export type VoiceCallPlanDeps = {
  autoLanguage?: boolean;
  loadDeviceVoiceEnabled: () => Promise<boolean>;
  loadTinyAsrEnabled?: () => Promise<boolean>;
  dictationAvailable: () => Promise<boolean>;
  loadVoiceStatus: () => Promise<VoiceCallStatus>;
};

/**
 * Chooses the call input/output path before any provider setup is required.
 * A device voice preference is fail-closed like speakText: a read failure must
 * not turn a local-only reply into hosted voice traffic.
 */
export async function resolveVoiceCallPlan(
  deps: VoiceCallPlanDeps,
  purpose: "call" | "dictation" = "call",
): Promise<VoiceCallPlan> {
  let deviceVoiceEnabled = false;
  try {
    deviceVoiceEnabled = await deps.loadDeviceVoiceEnabled();
  } catch {
    deviceVoiceEnabled = true;
  }

  const autoLanguage = purpose === "call" && deps.autoLanguage;
  let tinyAsrEnabled = false;
  if (deps.loadTinyAsrEnabled) {
    try {
      tinyAsrEnabled = await deps.loadTinyAsrEnabled();
    } catch {
      tinyAsrEnabled = false;
    }
  }
  if (
    (deviceVoiceEnabled || (purpose === "dictation" && tinyAsrEnabled)) &&
    !autoLanguage &&
    (await deps.dictationAvailable())
  ) {
    return { kind: "device", transcribe: false };
  }

  const status = await deps.loadVoiceStatus();
  if (purpose === "dictation") {
    if (status.transcribe) return { kind: "provider", transcribe: true };
    return !deviceVoiceEnabled && (await deps.dictationAvailable())
      ? { kind: "device", transcribe: false }
      : { kind: "dictation" };
  }
  if (deviceVoiceEnabled) {
    return status.transcribe ? { kind: "device", transcribe: true } : { kind: "dictation" };
  }
  if (autoLanguage && !status.transcribe && !status.realtime) return { kind: "dictation" };
  if (!status.ready) return { kind: "settings" };
  if (!status.transcribe && !status.realtime && !(await deps.dictationAvailable()))
    return { kind: "dictation" };

  const useTinyAsrForCall =
    tinyAsrEnabled && !autoLanguage && !status.realtime && (await deps.dictationAvailable());
  return {
    kind: "provider",
    transcribe: useTinyAsrForCall ? false : status.transcribe,
    ...(status.realtime ? { realtime: true, realtimeOnly: status.realtimeOnly } : {}),
  };
}

/** True only when the provider is ready to transcribe. Any other outcome is false. */
export async function probeProviderTranscribe(
  loadVoiceStatus: () => Promise<VoiceCallStatus>,
): Promise<boolean> {
  try {
    return (await loadVoiceStatus()).transcribe;
  } catch {
    return false;
  }
}

/** Personalize the greeting only when the profile arrives within 500 ms. */
export async function loadCallCallerName(
  loadMe: () => Promise<{ name?: string | null }>,
): Promise<string | undefined> {
  const deadline = requestDeadline(500, "Caller profile lookup timed out");
  try {
    const me = await withAbort(loadMe(), deadline.signal);
    return displayName(me?.name, "").split(/\s+/)[0] || undefined;
  } catch {
    return undefined;
  } finally {
    deadline.dispose();
  }
}
