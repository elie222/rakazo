import { describe, expect, it } from "vitest";
import type { StatefulFormField } from "./stateful-blocks.js";
import {
  computeMapBounds,
  toggleChecklistItem,
  validateFormSubmission,
} from "./stateful-blocks.js";

describe("toggleChecklistItem", () => {
  it("toggles only the matching item immutably", () => {
    const items = [
      { id: "a", label: "Pack", checked: false },
      { id: "b", label: "Book", checked: true },
    ];
    const next = toggleChecklistItem(items, "a");
    expect(next).toEqual([
      { id: "a", label: "Pack", checked: true },
      { id: "b", label: "Book", checked: true },
    ]);
    expect(items[0]?.checked).toBe(false);
    expect(toggleChecklistItem(items, "missing")).toEqual(items);
  });
});

describe("validateFormSubmission", () => {
  const fields: StatefulFormField[] = [
    { id: "date", label: "Date", kind: "date", required: true },
    { id: "guests", label: "Guests", kind: "number", required: true, min: 1, max: 10 },
    { id: "tier", label: "Tier", kind: "choice", options: ["standard", "vip"] },
    { id: "note", label: "Note", kind: "text", maxLength: 10 },
  ];

  it("returns normalized values for valid submissions", () => {
    expect(
      validateFormSubmission(fields, {
        date: "2026-12-30",
        guests: "4",
        tier: "vip",
        note: " Window ",
      }),
    ).toEqual({
      ok: true,
      values: { date: "2026-12-30", guests: 4, tier: "vip", note: "Window" },
    });
  });

  it("reports per-field validation errors", () => {
    const result = validateFormSubmission(fields, {
      date: "30/12/2026",
      guests: 12,
      tier: "other",
      note: "way too long note",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(Object.keys(result.errors).sort()).toEqual(["date", "guests", "note", "tier"]);
    }
  });
});

describe("computeMapBounds", () => {
  it("computes bounds and center over valid pins only", () => {
    expect(computeMapBounds([])).toBeNull();
    expect(
      computeMapBounds([
        { id: "bad", label: "Bad", lat: 120, lng: 0 },
        { id: "p1", label: "A", lat: 10, lng: 20 },
        { id: "p2", label: "B", lat: 20, lng: 40 },
      ]),
    ).toEqual({
      minLat: 10,
      maxLat: 20,
      minLng: 20,
      maxLng: 40,
      centerLat: 15,
      centerLng: 30,
    });
  });
});
