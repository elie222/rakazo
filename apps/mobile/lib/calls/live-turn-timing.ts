import type { VoiceTiming } from "@rakazo/contracts";

// Estimate the last voiced frame locally. Never use the transcript timestamp:
// some providers deliver it only when the reply starts.
export function liveTurnTiming(report: (event: VoiceTiming) => void) {
  let last = -Infinity;
  let sustained = false;
  let arrival: number | undefined;
  function reset() {
    last = -Infinity;
    sustained = false;
    arrival = undefined;
  }
  return {
    reset,
    frame() {
      const now = performance.now();
      sustained = now - last < 150;
      last = now;
    },
    received() {
      const delay = performance.now() - last;
      if (!sustained || delay > 15_000) return reset();
      arrival = Math.round(delay);
    },
    started(provider: string) {
      if (arrival === undefined) return;
      const elapsedMs = Math.round(performance.now() - last);
      report({
        mode: "live_turn",
        provider: provider === "google" || provider === "openai" ? provider : "other",
        outcome: "playing",
        firstAudioReceivedMs: arrival,
        playbackStartMs: elapsedMs,
        elapsedMs,
      });
      reset();
    },
  };
}
