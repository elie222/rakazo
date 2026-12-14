import type { ControlSize } from "@autobots/ui-tokens/layout";

/**
 * The Tailwind classes for each control height in `@autobots/ui-tokens`, used by every form control
 * (Button, SelectTrigger, OptionSelect, Input). Tailwind finds classes by reading source, so they
 * are written out; `control-size.test.ts` holds them to the shared heights.
 */
export const controlHeight = {
  xs: "h-6",
  sm: "h-7",
  default: "h-8",
  lg: "h-9",
  xl: "h-12",
} as const satisfies Record<ControlSize, string>;

/** Square controls, such as icon buttons, on the same scale. */
export const controlSquare = {
  xs: "size-6",
  sm: "size-7",
  default: "size-8",
  lg: "size-9",
} as const satisfies Partial<Record<ControlSize, string>>;

export type { ControlSize };

export type FieldSize = Exclude<ControlSize, "xs">;
