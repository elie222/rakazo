import { VOICE_LIVE_SAMPLE_RATE } from "@rakazo/contracts/voice-live";

const NOTE_SAMPLES = 0.12 * VOICE_LIVE_SAMPLE_RATE;
const FADE_SAMPLES = 0.015 * VOICE_LIVE_SAMPLE_RATE;
/** Twice as loud as on the web: a phone's speaker is weak at these notes. */
const AMPLITUDE = 0.16 * 0x7fff;

/** Falling when the connection is lost, rising when it is back, as on the web. */
export const AWAY_NOTES_HZ = [425, 320];
export const BACK_NOTES_HZ = [320, 425];
/** Two soft notes while an outgoing call connects, so silence does not read as a dead call. */
export const RING_NOTES_HZ = [425, 425];

/** Notes as speech for the live call's own player; another player would take its audio session. */
export function cueAudio(notesHz: number[]): string {
  const length = notesHz.length * NOTE_SAMPLES;
  let pcm = "";
  let angle = 0;
  for (let i = 0; i < length; i += 1) {
    angle += (2 * Math.PI * notesHz[Math.floor(i / NOTE_SAMPLES)]!) / VOICE_LIVE_SAMPLE_RATE;
    const fade = Math.min(1, i / FADE_SAMPLES, (length - i) / FADE_SAMPLES);
    const sample = Math.round(Math.sin(angle) * fade * AMPLITUDE);
    pcm += String.fromCharCode(sample & 0xff, (sample >> 8) & 0xff);
  }
  return btoa(pcm);
}
