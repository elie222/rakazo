export const QUALIFIED_VOICE_ID_SEPARATOR = "::";

export interface ParsedQualifiedVoiceId {
  /** Provider ID when qualified (e.g. `fish-audio`), or `undefined` for legacy bare IDs. */
  provider?: string;
  /** Bare voice ID understood by the target provider. */
  voiceId: string;
}

/**
 * Format a provider-qualified voice ID (`<provider>::<voiceId>`) following #5411.
 * Throws if either segment is empty or if `provider` contains the separator.
 */
export function qualifiedVoiceId(provider: string, voiceId: string): string {
  const cleanProvider = provider.trim().toLowerCase();
  const cleanVoiceId = voiceId.trim();
  if (!cleanProvider || cleanProvider.includes(QUALIFIED_VOICE_ID_SEPARATOR)) {
    throw new Error("Voice provider ID must be non-empty and must not contain '::'.");
  }
  if (!cleanVoiceId) {
    throw new Error("Voice ID must not be empty.");
  }
  return `${cleanProvider}${QUALIFIED_VOICE_ID_SEPARATOR}${cleanVoiceId}`;
}

/**
 * Parse a stored bot voice ID.
 * - `<provider>::<voiceId>` returns `{ provider, voiceId }`.
 * - A bare ID preserves existing behavior by returning `{ voiceId }` with `provider: undefined`.
 */
export function parseQualifiedVoiceId(value: string): ParsedQualifiedVoiceId {
  const trimmed = value.trim();
  const sepIndex = trimmed.indexOf(QUALIFIED_VOICE_ID_SEPARATOR);
  if (sepIndex === -1) {
    return { voiceId: trimmed };
  }
  const provider = trimmed.slice(0, sepIndex).trim().toLowerCase();
  const voiceId = trimmed.slice(sepIndex + QUALIFIED_VOICE_ID_SEPARATOR.length).trim();
  if (!provider || !voiceId) {
    return { voiceId: trimmed };
  }
  return { provider, voiceId };
}
