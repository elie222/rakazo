import type { CollectionField } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { collectionRecordTitle, formatFieldValue } from "./record-format.js";

it("uses the current option label when a select supplies the record title", () => {
  const field: CollectionField = {
    id: "stage",
    name: "Stage",
    type: "select",
    primary: true,
    options: [{ id: "s1", label: "In progress" }],
  };
  const record = { values: { stage: "s1", title: "Fallback" } };
  expect(collectionRecordTitle([field], record, "Untitled")).toBe("In progress");
});

describe("formatFieldValue", () => {
  it("shows option labels for a multi-select field instead of option ids", () => {
    const field: CollectionField = {
      id: "stage",
      name: "Stage",
      type: "multi_select",
      options: [
        { id: "in_progress", label: "Working on it" },
        { id: "done", label: "Finished" },
      ],
    };
    expect(formatFieldValue(field, ["in_progress", "done"], "Yes", "No")).toBe(
      "Working on it, Finished",
    );
  });

  it("shows an impossible stored day as stored instead of the next month", () => {
    const field: CollectionField = { id: "due", name: "Due", type: "date" };
    expect(formatFieldValue(field, "2026-04-31", "Yes", "No")).toBe("2026-04-31");
    expect(formatFieldValue(field, "2026-12-01T99:00:00Z", "Yes", "No")).toBe(
      "2026-12-01T99:00:00Z",
    );
  });

  it("shows an object value as JSON instead of [object Object]", () => {
    const field: CollectionField = { id: "meta", name: "Meta", type: "text" };
    expect(formatFieldValue(field, { a: 1 }, "Yes", "No")).toBe('{"a":1}');
  });

  it("shows a date saved with a time as a readable day", () => {
    const field: CollectionField = { id: "due", name: "Due", type: "date" };
    const savedAt = new Date(2026, 5, 1, 9, 30).toISOString();
    expect(formatFieldValue(field, savedAt, "Yes", "No")).toBe(
      new Date(2026, 5, 1).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      }),
    );
  });
});

it("keeps a calendar date even when the viewer's zone skipped the whole day", () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = "Pacific/Apia";
    const field: CollectionField = { id: "due", name: "Due", type: "date" };
    expect(formatFieldValue(field, "2011-12-30", "Yes", "No")).toBe(
      new Date("2011-12-30").toLocaleDateString(undefined, {
        timeZone: "UTC",
        month: "short",
        day: "numeric",
        year: "numeric",
      }),
    );
    expect(formatFieldValue(field, "2011-12-30", "Yes", "No", "tr")).toBe("30 Ara 2011");
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});
