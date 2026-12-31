import { describe, expect, it } from "vitest";
import { resampleTo16k } from "./tinyasr-speech";

describe("resampleTo16k", () => {
  it("returns the same buffer when already 16 kHz", () => {
    const input = new Float32Array([0.1, 0.2, 0.3, 0.4]);
    expect(resampleTo16k(input, 16_000)).toBe(input);
  });

  it("downsamples 48 kHz audio by 3x", () => {
    const input = new Float32Array(480);
    for (let i = 0; i < input.length; i += 1) input[i] = Math.sin((2 * Math.PI * i) / 48);
    const out = resampleTo16k(input, 48_000);
    expect(out.length).toBe(160);
    expect(out[0]).toBeCloseTo(input[0] ?? 0, 4);
  });
});
