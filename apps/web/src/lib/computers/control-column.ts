/**
 * The column of controls over a computer's screen with a mouse: whether it is hidden down to its
 * one handle, and where along the right edge that handle sits. Both are kept on this device, for
 * every bot and computer.
 */

import { createStoredPreference } from "../preferences/stored-preference";

export const CONTROL_COLUMN_HIDDEN_STORAGE_KEY = "rakazo.computerControlColumn.hidden";
export const CONTROL_HANDLE_STORAGE_KEY = "rakazo.computerControlColumn.handle";

/** Where the handle starts: halfway down the right edge. */
const DEFAULT_HANDLE_POSITION = 0.5;

/** A share of the way down, from 0 at the top to 1 at the bottom. */
export const clampHandlePosition = (value: number) => Math.min(1, Math.max(0, value));

export const controlColumnHiddenPreference = createStoredPreference<boolean>({
  key: CONTROL_COLUMN_HIDDEN_STORAGE_KEY,
  parse: (raw) => raw === "hidden",
  serialize: (hidden) => (hidden ? "hidden" : null),
});

/** How far down the screen the handle sits, as a share of the way it can travel. */
export const controlHandlePositionPreference = createStoredPreference<number>({
  key: CONTROL_HANDLE_STORAGE_KEY,
  parse: (raw) => {
    const value = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
    return Number.isFinite(value) ? clampHandlePosition(value) : DEFAULT_HANDLE_POSITION;
  },
  serialize: (position) => String(clampHandlePosition(position)),
});
