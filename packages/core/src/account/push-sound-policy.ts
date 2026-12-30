export const PUSH_SOUND_MODES = ["off", "attention", "all"] as const;
export type PushSoundMode = (typeof PUSH_SOUND_MODES)[number];

const ATTENTION_KINDS: ReadonlySet<string> = new Set(["help", "takeover", "failure"]);

/**
 * Normalize a push notification sound preference, defaulting to `"off"`
 * to preserve existing silent-message behavior.
 */
export function parsePushSoundMode(raw: string | null | undefined): PushSoundMode {
  if (raw === "off" || raw === "attention" || raw === "all") return raw;
  return "off";
}

/**
 * Decide whether a push notification should include `sound: "default"`.
 */
export function shouldPlayPushSound(input: {
  mode: PushSoundMode;
  kind: string | null | undefined;
}): boolean {
  if (input.mode === "all") return true;
  if (input.mode === "attention") {
    return typeof input.kind === "string" && ATTENTION_KINDS.has(input.kind);
  }
  return false;
}
