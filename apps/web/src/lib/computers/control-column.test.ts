// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import {
  CONTROL_COLUMN_HIDDEN_STORAGE_KEY,
  CONTROL_HANDLE_STORAGE_KEY,
  clampHandlePosition,
  controlColumnHiddenPreference,
  controlHandlePositionPreference,
} from "./control-column";

/** Reads what a fresh page would, from what is saved now. */
function storageEvent(key: string) {
  window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
}

afterEach(() => {
  localStorage.clear();
  storageEvent(CONTROL_COLUMN_HIDDEN_STORAGE_KEY);
  storageEvent(CONTROL_HANDLE_STORAGE_KEY);
});

describe("the column's kept state", () => {
  it("is shown, with the handle halfway down, until something is kept", () => {
    expect(controlColumnHiddenPreference.get()).toBe(false);
    expect(controlHandlePositionPreference.get()).toBe(0.5);
  });

  it("keeps hidden only while it is hidden", () => {
    controlColumnHiddenPreference.set(true);
    expect(localStorage.getItem(CONTROL_COLUMN_HIDDEN_STORAGE_KEY)).toBe("hidden");
    controlColumnHiddenPreference.set(false);
    expect(localStorage.getItem(CONTROL_COLUMN_HIDDEN_STORAGE_KEY)).toBeNull();
  });

  it("keeps the handle on the screen, whatever was saved", () => {
    for (const [saved, position] of [
      ["0.25", 0.25],
      ["7", 1],
      ["-1", 0],
      ["", 0.5],
      ["nowhere", 0.5],
    ] as const) {
      localStorage.setItem(CONTROL_HANDLE_STORAGE_KEY, saved);
      storageEvent(CONTROL_HANDLE_STORAGE_KEY);
      expect(controlHandlePositionPreference.get(), saved).toBe(position);
    }
    controlHandlePositionPreference.set(1.5);
    expect(localStorage.getItem(CONTROL_HANDLE_STORAGE_KEY)).toBe("1");
    expect(clampHandlePosition(-0.5)).toBe(0);
  });
});
