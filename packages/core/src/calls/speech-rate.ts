/** Speeds for calls, read-aloud and voice notes, in button order. */
export const SPEECH_RATES = [1, 1.25, 1.5, 2] as const;
export type SpeechRate = (typeof SPEECH_RATES)[number];

export const DEFAULT_SPEECH_RATE: SpeechRate = 1;

/** A saved speed, or the default when nothing valid is saved. */
export function parseSpeechRate(value: string | null): SpeechRate {
  if (value === null) return DEFAULT_SPEECH_RATE;
  const rate = Number(value);
  return SPEECH_RATES.find((step) => step === rate) ?? DEFAULT_SPEECH_RATE;
}

/** Per-device speed for spoken replies and call speech. */
export const speechRatePreference = {
  key: "rakazo.speech-rate",
  parse: parseSpeechRate,
  serialize: (rate: SpeechRate) => (rate === DEFAULT_SPEECH_RATE ? null : String(rate)),
};

export function formatSpeechRate(rate: SpeechRate): string {
  return `${rate}×`;
}

export function nextSpeechRate(rate: SpeechRate): SpeechRate {
  return SPEECH_RATES[SPEECH_RATES.indexOf(rate) + 1] ?? DEFAULT_SPEECH_RATE;
}
