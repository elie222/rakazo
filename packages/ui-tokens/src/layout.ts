/**
 * Sizes in points (CSS pixels) that every client draws with, so a control or card is the same
 * size wherever it appears. Web reads `controlHeight` through `control-size.ts`; the native
 * clients read these values directly or through generated files.
 */

/** One height per size name for every form control, so controls side by side line up. */
export const controlHeight = { xs: 24, sm: 28, default: 32, lg: 36, xl: 48 } as const;

export type ControlSize = keyof typeof controlHeight;

/** The smallest control a finger can reliably hit. */
export const touchTarget = 44;

/** List rows: a settings row, and a compact row inside a panel or card. */
export const rowHeight = { default: 52, compact: 40 } as const;

/** Corner radii by what they round. A pill or circle rounds by half its height instead. */
export const radius = {
  /** A small mark: a check box, a disclosure toggle, a tool's icon tile. */
  mark: 6,
  /** A small button or input inside a settings row. */
  control: 8,
  /** A block inside a card: a choice, an attached file, a pane's navigation item. */
  inset: 10,
  /** A row on a quiet fill: a search result, a routine. */
  row: 12,
  /** A card, a form field, a full-width button, an attachment. */
  card: 14,
  /** A message bubble and a card in a transcript. */
  bubble: 18,
  composer: 22,
  /** A panel floating over the page, such as the sign-in card. */
  sheet: 28,
} as const;
