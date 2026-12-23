import { deferred } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import { pickUp } from "./call-pickup.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("stops ringing immediately on abort and releases a late microphone grant", async () => {
  vi.useFakeTimers();
  const stopTone = vi.fn();
  const close = vi.fn(async () => undefined);
  vi.stubGlobal(
    "AudioContext",
    class {
      currentTime = 0;
      destination = {};
      createOscillator() {
        return { frequency: { value: 0 }, connect: vi.fn(), start: vi.fn(), stop: stopTone };
      }
      createGain() {
        return { gain: { value: 0, setValueAtTime: vi.fn() }, connect: vi.fn() };
      }
      close = close;
    },
  );
  const grant = deferred<MediaStream>();
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia: () => grant.promise,
    },
  });
  const controller = new AbortController();
  const pending = pickUp(controller.signal);
  controller.abort();
  expect(stopTone).toHaveBeenCalledOnce();
  const stopTrack = vi.fn();
  grant.resolve({ getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream);
  await pending;
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it("removes its abort listeners when ringing finishes normally", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const addSpy = vi.spyOn(controller.signal, "addEventListener");
  const removeSpy = vi.spyOn(controller.signal, "removeEventListener");

  const pending = pickUp(controller.signal);
  await vi.advanceTimersByTimeAsync(2_000);
  await pending;

  expect(removeSpy).toHaveBeenCalledTimes(addSpy.mock.calls.length);
});
