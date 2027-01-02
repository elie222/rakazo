import type { CollectionField } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { monthGridDays } from "../calendar/local-day.js";
import {
  collectionRecordDayKeys,
  collectionRecordTitle,
  formatFieldValue,
} from "./record-format.js";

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
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

describe("collectionRecordDayKeys", () => {
  const december = monthGridDays(new Date(2026, 11, 15));
  const due: CollectionField = { id: "due", name: "Due", type: "date" };
  const title: CollectionField = { id: "title", name: "Title", type: "text", primary: true };
  const start: CollectionField = { id: "start", name: "Start", type: "date" };

  it("plots a date-only field on that calendar day when startsAt is unset", () => {
    expect(
      collectionRecordDayKeys(
        [title, due],
        { startsAt: null, endsAt: null, values: { title: "Ship", due: "2026-12-26" } },
        december,
      ),
    ).toEqual(["2026-12-26"]);
  });

  it("keeps a date-only field on that calendar day in US Pacific time", () => {
    const previous = process.env.TZ;
    try {
      process.env.TZ = "America/Los_Angeles";
      expect(
        collectionRecordDayKeys(
          [due],
          { startsAt: null, endsAt: null, values: { due: "2026-12-26" } },
          december,
        ),
      ).toEqual(["2026-12-26"]);
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });

  it("keeps startsAt and endsAt multi-day plotting ahead of a date field", () => {
    expect(
      collectionRecordDayKeys(
        [due],
        {
          startsAt: new Date(2026, 11, 10, 9).toISOString(),
          endsAt: new Date(2026, 11, 12, 9).toISOString(),
          values: { due: "2026-12-26" },
        },
        december,
      ),
    ).toEqual(["2026-12-10", "2026-12-11", "2026-12-12"]);
  });

  it("plots a full ISO datetime in a date field on its local day", () => {
    const startsAt = new Date(2026, 11, 26, 15).toISOString();
    expect(
      collectionRecordDayKeys(
        [due],
        { startsAt: null, endsAt: null, values: { due: startsAt } },
        december,
      ),
    ).toEqual(["2026-12-26"]);
  });

  it("plots an hour-only ISO offset datetime on its local calendar day", () => {
    const previous = process.env.TZ;
    try {
      process.env.TZ = "UTC";
      expect(
        collectionRecordDayKeys(
          [due],
          { startsAt: null, endsAt: null, values: { due: "2026-12-26T12:00:00+05" } },
          december,
        ),
      ).toEqual(["2026-12-26"]);
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });

  it("plots an hour-only ISO offset on the previous local day in US Pacific time", () => {
    const previous = process.env.TZ;
    try {
      process.env.TZ = "America/Los_Angeles";
      expect(
        collectionRecordDayKeys(
          [due],
          { startsAt: null, endsAt: null, values: { due: "2026-12-26T12:00:00+05" } },
          december,
        ),
      ).toEqual(["2026-12-25"]);
      expect(
        collectionRecordDayKeys(
          [due],
          { startsAt: null, endsAt: null, values: { due: "2026-12-26T02:00:00Z" } },
          december,
        ),
      ).toEqual(["2026-12-25"]);
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });

  it("uses the first date field with a real value", () => {
    expect(
      collectionRecordDayKeys(
        [title, due],
        { startsAt: null, endsAt: null, values: { title: "Ship", due: "2026-12-26" } },
        december,
      ),
    ).toEqual(["2026-12-26"]);
    expect(
      collectionRecordDayKeys(
        [start, due],
        { startsAt: null, endsAt: null, values: { start: "", due: "2026-12-26" } },
        december,
      ),
    ).toEqual(["2026-12-26"]);
  });

  it("ignores blank, non-string, and impossible date field values", () => {
    const record = (dueValue: unknown) => ({
      startsAt: null,
      endsAt: null,
      values: { due: dueValue },
    });
    expect(collectionRecordDayKeys([due], record(""), december)).toEqual([]);
    expect(collectionRecordDayKeys([due], record("not-a-date"), december)).toEqual([]);
    expect(collectionRecordDayKeys([due], record("2026-02-31"), december)).toEqual([]);
    expect(collectionRecordDayKeys([due], record(123), december)).toEqual([]);
    expect(collectionRecordDayKeys([due], record(null), december)).toEqual([]);
  });

  it("returns no days when values is missing at runtime", () => {
    const record = { startsAt: null, endsAt: null };
    expect(() => collectionRecordDayKeys([due], record, december)).not.toThrow();
    expect(collectionRecordDayKeys([due], record, december)).toEqual([]);
  });

  it("omits a date field that falls outside the visible month grid", () => {
    expect(
      collectionRecordDayKeys(
        [due],
        { startsAt: null, endsAt: null, values: { due: "2027-02-01" } },
        december,
      ),
    ).toEqual([]);
  });
});
