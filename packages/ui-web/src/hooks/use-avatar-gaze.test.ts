import { describe, expect, it } from "vitest";
import { avatarGaze } from "./use-avatar-gaze.js";

const numbers = (transform: string) => transform.match(/-?\d+(\.\d+)?/g)!.map(Number);

describe("avatarGaze", () => {
  it("faces a pointer on the avatar itself without moving", () => {
    expect(avatarGaze(0, 0, 36, 100)).toEqual({
      head: "translate(0px, 0px) scale(1, 1)",
      eyes: "translate(0px, 0px) scale(1, 1)",
    });
  });

  it("slides the eyes toward the pointer and narrows the face along the turn", () => {
    const [eyeX, eyeY, eyeScaleX, eyeScaleY] = numbers(avatarGaze(120, 0, 36, 100)!.eyes);
    expect(eyeX).toBeGreaterThan(10);
    expect(eyeY).toBe(0);
    expect(eyeScaleX).toBeLessThan(1);
    expect(eyeScaleY).toBe(1);
    const [headX, , headScaleX, headScaleY] = numbers(avatarGaze(120, 0, 36, 100)!.head);
    expect(headX).toBeGreaterThan(0);
    expect(headX).toBeLessThan(eyeX!);
    expect(headScaleX).toBeLessThan(1);
    expect(headScaleY).toBe(1);
  });

  it("mirrors left and right, and up and down", () => {
    const [rightX, downY] = numbers(avatarGaze(30, 20, 36, 100)!.eyes);
    const [leftX, upY] = numbers(avatarGaze(-30, -20, 36, 100)!.eyes);
    expect(leftX).toBe(-rightX!);
    expect(upY).toBe(-downY!);
    expect(downY).toBeGreaterThan(0);
  });

  it("keeps the eyes inside the widest look of the authored clips", () => {
    for (const [dx, dy] of [
      [280, 0],
      [-280, 0],
      [0, 44],
      [100, -40],
    ] as const) {
      const [x, y] = numbers(avatarGaze(dx, dy, 36, 100)?.eyes ?? "0 0");
      expect(Math.abs(x!)).toBeLessThanOrEqual(18.1);
      expect(Math.abs(y!)).toBeLessThanOrEqual(14.7);
    }
  });

  it("scales the move to the avatar's view box", () => {
    const [small] = numbers(avatarGaze(60, 0, 36, 100)!.eyes);
    const [large] = numbers(avatarGaze(60, 0, 36, 250)!.eyes);
    expect(large).toBeCloseTo(small! * 2.5, 1);
  });

  it("ignores a pointer out of reach: far along the row, or a row away", () => {
    expect(avatarGaze(36 * 8, 0, 36, 100)).toBeNull();
    expect(avatarGaze(0, 36 * 1.25, 36, 100)).toBeNull();
    expect(avatarGaze(0, -52, 36, 100)).toBeNull();
    expect(avatarGaze(10, 10, 0, 100)).toBeNull();
  });

  it("gives the same pose for a pointer that moved less than a visible step", () => {
    expect(avatarGaze(100.04, 10.03, 36, 100)).toEqual(avatarGaze(100, 10, 36, 100));
    expect(avatarGaze(104, 10, 36, 100)).not.toEqual(avatarGaze(100, 10, 36, 100));
  });

  it("keeps the scale grid centred on one at any size", () => {
    // 33.3 px: a grid anchored at zero would put the edge of the reach at 1.005, not 1.
    expect(avatarGaze(33.3 * 7.99, 0, 33.3, 100)).toEqual({
      head: expect.stringMatching(/scale\(1, 1\)$/),
      eyes: expect.stringMatching(/scale\(1, 1\)$/),
    });
  });

  it("eases to the front toward the edge of its reach", () => {
    const [near] = numbers(avatarGaze(140, 0, 36, 100)!.eyes);
    const [far] = numbers(avatarGaze(270, 0, 36, 100)!.eyes);
    expect(far).toBeGreaterThan(0);
    expect(far).toBeLessThan(near! / 2);
  });
});
