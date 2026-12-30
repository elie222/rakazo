import type { VoiceTiming } from "@rakazo/contracts";

/** Wait through a natural breath before treating a pause as the end of a spoken turn. */
export const ENDPOINT_SILENCE_MS = 1_200;

type Milestone = Exclude<keyof VoiceTiming, "mode" | "provider" | "outcome" | "elapsedMs">;

/** One summary per live connection or regular voice turn. All offsets share the same clock. */
export function voiceTiming(mode: VoiceTiming["mode"], report: (event: VoiceTiming) => void) {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const times: Partial<Record<Milestone, number>> = {};
  let finished = false;
  return {
    mark(field: Milestone) {
      times[field] ??= elapsed();
    },
    finish(outcome: VoiceTiming["outcome"]) {
      if (finished) return;
      finished = true;
      report({ mode, ...times, outcome, elapsedMs: elapsed() });
    },
  };
}
