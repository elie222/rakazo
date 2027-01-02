import { expect, it } from "vitest";
import { QuietTopUp } from "./quiet-top-up.js";

const RATE = 24_000;
const CHUNK = 4_800;

/** A sound of `ms`, as a voice of 125 Hz with its overtones, or almost silence. */
const sound = (ms: number, voiced = true) => {
  const pcm = Buffer.alloc(ms * 48);
  for (let i = 0; i < ms * 24; i++) {
    const turn = (2 * Math.PI * 125 * i) / RATE;
    const voice = 6_000 * (Math.sin(turn) + 0.5 * Math.sin(2 * turn) + 0.3 * Math.sin(5 * turn));
    pcm.writeInt16LE(Math.round(voiced ? voice : 20 * Math.sin(turn)), i * 2);
  }
  return pcm;
};
const quiet = (ms: number) => sound(ms, false);

/** Plays speech of which `every` ms pass for each 100 that arrive, and says how each chunk grew. */
const play = (speech: Buffer, { leftMs = 200, every = 100, topUp = new QuietTopUp() } = {}) => {
  const chunks: Buffer[] = [];
  const grewMs: number[] = [];
  let left = leftMs;
  let least = left;
  for (let at = 0; at < speech.length; at += CHUNK) {
    const chunk = speech.subarray(at, at + CHUNK);
    const played = topUp.fill(chunk, Math.max(0, left));
    chunks.push(played);
    grewMs.push((played.length - chunk.length) / 48);
    left += played.length / 48 - every;
    least = Math.min(least, left);
  }
  return { pcm: Buffer.concat(chunks), grewMs, least };
};
const longestSilenceMs = (pcm: Buffer) => {
  let longest = 0;
  let run = 0;
  for (let at = 0; at < pcm.length; at += 2) {
    run = pcm.readInt16LE(at) === 0 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return longest / 24;
};
const steepest = (pcm: Buffer) => {
  let most = 0;
  for (let at = 2; at < pcm.length; at += 2) {
    most = Math.max(most, Math.abs(pcm.readInt16LE(at) - pcm.readInt16LE(at - 2)));
  }
  return most;
};

it.each([40, 60, 140])("puts no silence into a word with a closure of %i ms", (closureMs) => {
  const word = Buffer.concat([sound(230), quiet(closureMs), sound(200)]);
  const { pcm, grewMs } = play(Buffer.concat([word, word, word]), { leftMs: 0 });
  expect(longestSilenceMs(pcm)).toBeLessThan(5);
  expect(Math.max(...grewMs)).toBeLessThanOrEqual(15);
});

it("lengthens the pause between phrases once, also when it spans chunks", () => {
  // The pause is from 250 to 450 ms, so no chunk alone holds enough of it.
  const speech = Buffer.concat([sound(250), quiet(200), sound(250)]);
  const { pcm, grewMs } = play(speech, { leftMs: 300 });
  expect(grewMs).toEqual([0, 0, 0, 200, 0, 0, 0]);
  expect(longestSilenceMs(pcm)).toBeGreaterThanOrEqual(200);
  expect(steepest(pcm)).toBeLessThanOrEqual(steepest(speech));
});

it("lengthens a long pause no second time, but the next one again", () => {
  const speech = Buffer.concat([sound(200), quiet(400), sound(200), quiet(200), sound(200)]);
  const { grewMs } = play(speech, { leftMs: 200, every: 150 });
  expect(grewMs.filter((ms) => ms > 15)).toHaveLength(2);
});

it("counts the quiet that went before, but not that of an earlier speech", () => {
  const topUp = new QuietTopUp();
  topUp.fill(quiet(100), Number.POSITIVE_INFINITY);
  topUp.begin(Buffer.alloc(0));
  expect(topUp.fill(quiet(100), 300)).toHaveLength(CHUNK);
  expect(topUp.fill(quiet(100), 450)).toHaveLength(CHUNK + 50 * 48);
});

it("slows speech that comes 4 % late by no more than 6 %, without a click or a gap", () => {
  const speech = sound(20_000);
  const { pcm, grewMs, least } = play(speech, { every: 104 });
  expect(least).toBeGreaterThan(50);
  for (let second = 0; second + 10 <= grewMs.length; second += 10) {
    const grew = grewMs.slice(second, second + 10).reduce((sum, ms) => sum + ms, 0);
    // Whole periods are added, so one can belong to the second before.
    expect(grew).toBeLessThanOrEqual(60 + 15);
  }
  expect(pcm.length / speech.length).toBeGreaterThan(1.03);
  expect(pcm.length / speech.length).toBeLessThanOrEqual(1.06);
  expect(steepest(pcm)).toBeLessThanOrEqual(steepest(speech) * 1.05);
  // The same number of waves in every second: the voice is as high as before.
  const waves = (part: Buffer) => {
    let count = 0;
    for (let at = 2; at < part.length; at += 2) {
      if (part.readInt16LE(at - 2) < 0 && part.readInt16LE(at) >= 0) count += 1;
    }
    return count / (part.length / 48_000);
  };
  expect(Math.abs(waves(pcm) / waves(speech) - 1)).toBeLessThan(0.01);
});

it("gives speech as it came while the player has enough", () => {
  const speech = sound(1_000);
  expect(play(speech, { leftMs: 200 }).pcm).toEqual(speech);
  expect(play(Buffer.concat([speech, quiet(300)]), { leftMs: 500 }).grewMs).not.toContain(200);
});

it("does not stretch hiss, and takes chunks of any length", () => {
  let seed = 1;
  const hiss = Buffer.alloc(CHUNK * 5);
  for (let at = 0; at < hiss.length; at += 2) {
    seed = (seed * 48_271) % 2_147_483_647;
    hiss.writeInt16LE((seed % 8_000) - 4_000, at);
  }
  expect(play(hiss, { leftMs: 0 }).pcm).toEqual(hiss);
  const topUp = new QuietTopUp();
  for (const bytes of [0, 1, 2, 7, 481]) {
    expect(topUp.fill(Buffer.alloc(bytes), 0)).toHaveLength(bytes);
  }
});
