/** With less than this left to play, speech slows down, */
const STRETCH_BELOW_MS = 200;
/** and with this or less by as much as it may. */
const STRETCH_FULLY_MS = 100;
const MOST_STRETCH = 0.06;
/** At 24 kHz: 4 to 15 ms, which holds at least one period of any voice. */
const SHORTEST_PERIOD = 96;
const LONGEST_PERIOD = 360;
/** How alike two neighbouring periods are, at least; 1 is the same. Hiss and clicks are not. */
const ALIKE = 0.8;
/** The search looks at every fourth sample first. */
const COARSE = 4;
const PLACE_STEP = 60;

/**
 * Slows speech down without a change of pitch: now and then one period of the voice is said twice,
 * blended with its neighbour. Each chunk is changed only inside, so nothing waits for the next one
 * and the seams between chunks stay as they were.
 */
export class SpeechStretch {
  /** The end of the last chunk, for a period that began there. */
  private past = new Int16Array(0);
  /** Samples said twice that are yet to be spread over the speech that follows. */
  private owed = 0;

  reset(): void {
    this.past = new Int16Array(0);
    this.owed = 0;
  }

  /** The next chunk of PCM16, up to one period longer if the player has only `leftMs` to play. */
  take(pcm: Buffer, leftMs: number): Buffer {
    const start = this.past.length;
    const count = pcm.length >> 1;
    const samples = new Int16Array(start + count);
    samples.set(this.past);
    for (let i = 0; i < count; i++) samples[start + i] = pcm.readInt16LE(i * 2);
    this.past = samples.slice(-LONGEST_PERIOD);

    const low = (STRETCH_BELOW_MS - leftMs) / (STRETCH_BELOW_MS - STRETCH_FULLY_MS);
    const rate = MOST_STRETCH * Math.min(Math.max(low, 0), 1);
    const from = rate ? start + Math.ceil(this.owed / rate) : samples.length;
    const twice = from < samples.length ? periodToRepeat(samples, from) : undefined;
    this.owed = Math.max(0, this.owed - count * rate);
    if (!twice) return pcm;
    const { at, period } = twice;
    // What follows the period is still to pay for it.
    this.owed = Math.max(0, period - (samples.length - at) * rate);
    const blend = Buffer.alloc(period * 2);
    for (let i = 0; i < period; i++) {
      const share = i / period;
      const sample = samples[at + i]! * (1 - share) + samples[at - period + i]! * share;
      blend.writeInt16LE(Math.round(sample), i * 2);
    }
    const cut = (at - start) * 2;
    return Buffer.concat([pcm.subarray(0, cut), blend, pcm.subarray(cut)]);
  }
}

/** Where the samples from `from` on repeat the ones just before most closely. */
function periodToRepeat(samples: Int16Array, from: number) {
  let best = { at: 0, period: 0, alike: 0 };
  const look = (at: number, period: number, step: number) => {
    if (at < period || at + period > samples.length) return;
    const alike = likeness(samples, at, period, step);
    if (alike > best.alike) best = { at, period, alike };
  };
  for (let at = from; at + SHORTEST_PERIOD <= samples.length; at += PLACE_STEP) {
    for (let period = SHORTEST_PERIOD; period <= LONGEST_PERIOD; period += COARSE) {
      look(at, period, COARSE);
    }
  }
  const { at, period } = best;
  best = { at, period, alike: 0 };
  const shortest = Math.max(period - COARSE + 1, SHORTEST_PERIOD);
  const longest = Math.min(period + COARSE - 1, LONGEST_PERIOD);
  for (let near = shortest; near <= longest; near++) look(at, near, 1);
  return best.alike >= ALIKE ? best : undefined;
}

/** Of the `period` samples before `at` and after it, in shape and loudness: 1 at most. */
function likeness(samples: Int16Array, at: number, period: number, step: number): number {
  let shared = 0;
  let energy = 0;
  for (let i = 0; i < period; i += step) {
    const before = samples[at - period + i]!;
    const after = samples[at + i]!;
    shared += before * after;
    energy += before * before + after * after;
  }
  return energy ? (2 * shared) / energy : 0;
}
