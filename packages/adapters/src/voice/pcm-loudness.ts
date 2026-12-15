/** RMS of a PCM16 chunk above which someone is speaking. */
const LOUD = 250;
/** Steady noise is never taken to be louder than this. */
const LOUDEST_NOISE = 1_200;
/** Chunks to judge the noise by, and the fewest that tell anything about it. */
const NOISE_CHUNKS = 500;
const MIN_NOISE_CHUNKS = 50;

function loudness(pcm: Buffer): number {
  const samples = pcm.length >> 1;
  if (!samples) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) sum += pcm.readInt16LE(i * 2) ** 2;
  return Math.sqrt(sum / samples);
}

/** Whether a chunk of PCM16 holds speech rather than silence or faint noise. */
export function isLoud(pcm: Buffer): boolean {
  return loudness(pcm) > LOUD;
}

/** Tells a caller's speech from the noise around them, as in a street. */
export class CallerLoudness {
  private recent: number[] = [];

  /** Takes the chunks in order. */
  isSpeech(pcm: Buffer): boolean {
    const level = loudness(pcm);
    this.recent.push(level);
    if (this.recent.length > NOISE_CHUNKS) this.recent.shift();
    if (level <= LOUD || this.recent.length < MIN_NOISE_CHUNKS) return level > LOUD;
    // Speech is full of short pauses, in which only the noise is left.
    const quietest = this.recent.toSorted((a, b) => a - b)[Math.floor(this.recent.length / 10)]!;
    return level > Math.min(quietest * 2, LOUDEST_NOISE);
  }
}
