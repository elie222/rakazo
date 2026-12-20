import { expect, it } from "vitest";
import { liveUtterance } from "./live-utterance";

it("keeps the onset across a brief pause and emits only once after silence", () => {
  const speech = liveUtterance();
  function send(level: number, count: number) {
    const frame = new Float32Array(480).fill(level);
    const pcm = new Uint8Array(640).fill(level ? 1 : 0);
    const out = [];
    for (let i = 0; i < count; i++) {
      const result = speech.push(frame, pcm);
      if (result) out.push(result);
    }
    return out;
  }
  expect(send(0, 50)).toEqual([]);
  expect(send(0.1, 10)).toEqual([]);
  expect(send(0, 12)).toEqual([]);
  expect(send(0.1, 5)).toEqual([]);
  const results = send(0, 50);
  expect(results).toHaveLength(1);
  expect(results[0]?.indexOf(1)).toBeGreaterThan(0);
  expect(results[0]?.filter(Boolean)).toHaveLength(15 * 640);
  send(0.1, 10);
  speech.reset();
  expect(send(0, 50)).toEqual([]);
  send(0.1, 1600);
  expect(send(0, 30)).toEqual([]);
});
