export const WAVEFORM_BAR_COUNT = 80;

export function emptyWaveform(count = WAVEFORM_BAR_COUNT): number[] {
  return Array.from({ length: count }, () => 0);
}

function clampAudioLevel(level: number): number {
  if (!Number.isFinite(level) || level <= 0) return 0;
  return level >= 1 ? 1 : level;
}

/** Shifts the rolling audio-level window left by one real sample. */
export function pushWaveformSample(
  samples: readonly number[],
  level: number,
  count = WAVEFORM_BAR_COUNT,
): number[] {
  const next = clampAudioLevel(level);
  const start = samples.length >= count ? samples.length - count + 1 : 0;
  const tail = samples.slice(start);
  while (tail.length < count - 1) tail.unshift(0);
  tail.push(next);
  return tail;
}

/** Maps a real normalized level in [0, 1] to a bar height; 0 stays on the flat baseline. */
export function waveformBarHeight(level: number, minHeight: number, maxHeight: number): number {
  const clamped = clampAudioLevel(level);
  if (clamped === 0) return minHeight;
  return Math.round(minHeight + clamped * (maxHeight - minHeight));
}

/** Voice-memo style elapsed clock from confirmed saved audio: "00:00", or "1:02:03" past an hour. */
export function formatRecordingClock(savedMs: number): string {
  const total = Math.floor(Math.max(0, savedMs) / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${String(minutes).padStart(2, "0")}:${seconds}`;
}

type RecorderPhase = "loading" | "ready" | "starting" | "recording" | "saving" | "stopped";

/** Pure view flags for the minimal recorder stage, independent of React Native primitives. */
export function recorderStageState({
  hasBot,
  phase,
  recordCount,
}: {
  hasBot: boolean;
  phase: RecorderPhase;
  recordCount: number;
}) {
  const capturing = phase === "starting" || phase === "recording";
  return {
    showsRecorderStage: hasBot && (phase === "ready" || capturing || phase === "saving"),
    showsSavedHeaderAction: hasBot && phase === "ready" && recordCount > 0,
    controlMode: (phase === "saving" ? "saving" : capturing ? "recording" : "idle") as
      | "idle"
      | "recording"
      | "saving",
    waveformActive: phase === "recording",
  };
}
