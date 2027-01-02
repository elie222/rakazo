import { pcmMs } from "../../../voice/pcm-duration.js";
import { isLoud, loudness } from "../../../voice/pcm-loudness.js";
import { SpeechStretch } from "./speech-stretch.js";

/** The player should have this much left to play, so that chunks which come late leave no gap. */
const TOP_UP_TO_MS = 500;
/** A pause that grows by more than this sounds like a hesitation. */
const LONGEST_TOP_UP_MS = 200;
/** Shorter quiet is a consonant or a breath inside a phrase, and silence there sounds like a stutter. */
const PHRASE_PAUSE_MS = 150;
/** 10 ms of PCM16 at 24 kHz. */
const FRAME_BYTES = 480;
const SAMPLES_PER_MS = 24;
/** The faint sound of a pause fades out before the silence and in after it, over 2.5 ms. */
const FADE_SAMPLES = 60;

/**
 * GPT Live can send a long speech a little slower than it plays, which uses up what the player
 * holds back. This wins it back where it is hardly heard: with silence in the pauses between
 * phrases, and with slightly slower speech while there is no pause.
 */
export class QuietTopUp {
  /** How long it has been quiet at the end of the last chunk. */
  private quietMs = 0;
  /** That pause was lengthened already. */
  private filled = false;
  private readonly stretch = new SpeechStretch();

  /** A new speech begins with this, which is played as it is. */
  begin(pcm: Buffer): void {
    this.quietMs = 0;
    this.filled = false;
    this.stretch.reset();
    this.fill(pcm, Number.POSITIVE_INFINITY);
  }

  /** The speech's next chunk, made longer if the player has only `leftMs` to play. */
  fill(pcm: Buffer, leftMs: number): Buffer {
    const at = this.pauseIn(pcm, leftMs < TOP_UP_TO_MS);
    const stretched = this.stretch.take(pcm, at === undefined ? leftMs : Number.POSITIVE_INFINITY);
    if (at === undefined) return stretched;
    const missingMs = Math.min(TOP_UP_TO_MS - leftMs, LONGEST_TOP_UP_MS);
    return withSilence(pcm, at, Math.round(missingMs * SAMPLES_PER_MS) * 2);
  }

  /** Where to lengthen the pause this chunk is in or has, which is done once. */
  private pauseIn(pcm: Buffer, wanted: boolean): number | undefined {
    // A chunk that is quiet as a whole goes on with the pause, whatever one frame of it holds.
    const speaks = isLoud(pcm);
    let found: number | undefined;
    let quietest: { at: number; level: number } | undefined;
    for (let at = 0; at < pcm.length; at += FRAME_BYTES) {
      const frame = pcm.subarray(at, at + FRAME_BYTES);
      if (isLoud(frame)) {
        this.quietMs = 0;
        quietest = undefined;
        if (speaks) this.filled = false;
        continue;
      }
      this.quietMs += pcmMs(frame);
      const level = loudness(frame);
      if (!quietest || level < quietest.level) {
        quietest = { at: at + (frame.length >> 2) * 2, level };
      }
      if (!wanted || this.filled || found !== undefined || this.quietMs < PHRASE_PAUSE_MS) continue;
      found = quietest.at;
      this.filled = true;
    }
    return found;
  }
}

function withSilence(pcm: Buffer, at: number, bytes: number): Buffer {
  const before = Buffer.from(pcm.subarray(0, at));
  const after = Buffer.from(pcm.subarray(at));
  const fade = (part: Buffer, sample: number, distance: number) => {
    if (sample < 0 || sample * 2 + 1 >= part.length) return;
    part.writeInt16LE(
      Math.round((part.readInt16LE(sample * 2) * distance) / FADE_SAMPLES),
      sample * 2,
    );
  };
  for (let i = 0; i < FADE_SAMPLES; i++) {
    fade(before, (at >> 1) - 1 - i, i);
    fade(after, i, i);
  }
  return Buffer.concat([before, Buffer.alloc(bytes), after]);
}
