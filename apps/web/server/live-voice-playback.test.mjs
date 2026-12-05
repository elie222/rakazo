import assert from "node:assert/strict";
import test from "node:test";
import { Playback } from "../public/live-voice/playback.js";

const outputRate = 24_000;

function quarterSecond(sample = 1024) {
  const pcm = new DataView(new ArrayBuffer(outputRate / 2));
  for (let offset = 0; offset < pcm.byteLength; offset += 2) {
    pcm.setInt16(offset, sample, true);
  }
  return pcm.buffer;
}

function createPlayback() {
  const scheduled = [];
  const speaking = [];
  const overloads = [];
  const context = {
    currentTime: 0,
    createBuffer(_channels, length, rate) {
      const samples = new Float32Array(length);
      return { duration: length / rate, getChannelData: () => samples };
    },
    createBufferSource() {
      return {
        connect() {},
        disconnect() {},
        start(at) {
          scheduled.push({ at, source: this });
        },
        stop() {
          this.stopped = true;
        },
      };
    },
  };
  const playback = new Playback(
    context,
    (active) => speaking.push(active),
    () => overloads.push(context.currentTime),
  );
  return { playback, context, scheduled, speaking, overloads };
}

test("plays a one-second PCM burst completely and in order", () => {
  const { playback, scheduled, overloads } = createPlayback();
  const signedSamples = [1024, -2048, 3072, -4096];
  for (const sample of signedSamples) playback.play(quarterSecond(sample));

  assert.equal(scheduled.length, signedSamples.length);
  for (const [index, { at, source }] of scheduled.entries()) {
    assert.equal(at, scheduled[0].at + index / 4);
    const frames = source.buffer.getChannelData(0);
    assert.equal(frames.length, outputRate / 4);
    assert.ok(frames.every((frame) => frame === signedSamples[index] / 32768));
  }
  assert.deepEqual(overloads, []);
});

test("keeps the contiguous prefix and skips the remainder of an overloaded burst", () => {
  const { playback, context, scheduled, overloads } = createPlayback();
  const packet = quarterSecond();
  for (let packetIndex = 0; packetIndex < 7; packetIndex += 1) playback.play(packet);
  assert.equal(scheduled.length, 4);
  assert.deepEqual(overloads, [0]);

  context.currentTime = 0.2;
  playback.play(packet);
  assert.equal(scheduled.length, 4);
  assert.deepEqual(overloads, [0]);

  context.currentTime = 1.5;
  playback.play(packet);
  assert.equal(scheduled.length, 5);
});

test("an interrupt clears overloaded playback and cannot affect the next reply", () => {
  const { playback, scheduled, speaking } = createPlayback();
  const packet = quarterSecond();
  for (let packetIndex = 0; packetIndex < 5; packetIndex += 1) playback.play(packet);
  const settledLate = scheduled[0].source.onended;

  playback.clear();
  assert.ok(scheduled.every(({ source }) => source.stopped));
  assert.equal(speaking.at(-1), false);
  settledLate();
  assert.equal(speaking.filter((value) => !value).length, 1);

  playback.play(packet);
  assert.equal(scheduled.length, 5);
  assert.equal(speaking.at(-1), true);
});
