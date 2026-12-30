export const CUSTOM_VOICE_ID_MAX_LENGTH = 120;

export type CustomVoiceOption = {
  id: string;
  label: string;
  custom: boolean;
};

/**
 * Trim and validate a user-entered custom voice ID against the `voice/setVoice` 120-char limit.
 * Returns `null` when empty, over-length, or containing control characters.
 */
export function normalizeCustomVoiceId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > CUSTOM_VOICE_ID_MAX_LENGTH) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return trimmed;
}

/**
 * Keep a saved custom voice ID visible and selectable even when it is not in the catalog list.
 */
export function withSelectedCustomVoice<T extends { id: string; label?: string; name?: string }>(
  voices: readonly T[],
  selectedVoiceId: string | null | undefined,
): CustomVoiceOption[] {
  const options: CustomVoiceOption[] = voices.map((voice) => ({
    id: voice.id,
    label: voice.label ?? voice.name ?? voice.id,
    custom: false,
  }));
  const customId = normalizeCustomVoiceId(selectedVoiceId);
  if (!customId) return options;
  if (options.some((option) => option.id === customId)) return options;
  return [{ id: customId, label: customId, custom: true }, ...options];
}
