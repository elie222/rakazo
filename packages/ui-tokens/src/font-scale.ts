export const FONT_SIZE_PRESETS = ["small", "medium", "large"] as const;
export type FontSizePreset = (typeof FONT_SIZE_PRESETS)[number];

export const DEFAULT_FONT_SIZE_PRESET: FontSizePreset = "medium";

export const FONT_SIZE_SCALES: Readonly<Record<FontSizePreset, number>> = {
  small: 0.9,
  medium: 1,
  large: 1.15,
};

/**
 * Parse a persisted font-size preset, safely falling back to `"medium"`.
 */
export function parseFontSizePreset(raw: string | null | undefined): FontSizePreset {
  if (!raw) return DEFAULT_FONT_SIZE_PRESET;
  const normalized = raw.trim().toLowerCase();
  return (FONT_SIZE_PRESETS as readonly string[]).includes(normalized)
    ? (normalized as FontSizePreset)
    : DEFAULT_FONT_SIZE_PRESET;
}

/**
 * Return the multiplier associated with a font-size preset.
 */
export function fontScaleForPreset(preset: FontSizePreset): number {
  return FONT_SIZE_SCALES[preset];
}

/**
 * Scale a base pixel font size by the chosen preset while keeping a readable floor.
 */
export function scaleFontSize(basePx: number, preset: FontSizePreset): number {
  const scaled = Math.round(basePx * fontScaleForPreset(preset) * 100) / 100;
  return Math.max(10, scaled);
}
