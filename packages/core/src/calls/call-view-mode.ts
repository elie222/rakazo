export const CALL_VIEW_MODES = ["compact", "fullscreen"] as const;
export type CallViewMode = (typeof CALL_VIEW_MODES)[number];

/**
 * Normalize a voice call display mode, keeping `"compact"` as the default.
 */
export function parseCallViewMode(raw: string | null | undefined): CallViewMode {
  if (raw === "compact" || raw === "fullscreen") return raw;
  return "compact";
}

/**
 * Return the normalized ambient color-fill intensity (`0..1`) for the fullscreen call view.
 * Always returns `0` when reduced motion is preferred.
 */
export function callFillIntensity(input: {
  speaking: boolean;
  listening: boolean;
  reducedMotion?: boolean;
}): number {
  if (input.reducedMotion) return 0;
  if (input.speaking) return 1;
  if (input.listening) return 0.55;
  return 0.25;
}
