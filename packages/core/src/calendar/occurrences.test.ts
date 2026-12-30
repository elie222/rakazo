import { describe, expect, it } from "vitest";
import { calendarOccurrences } from "./occurrences.js";

const base = {
  id: "rt-1",
  botId: "bot-1",
  name: "Morning brief",
  timezone: "UTC",
  active: true,
  nextRunAt: null as Date | null,
  endsAt: null as Date | null,
};

describe("calendarOccurrences", () => {
  it("projects one-off @once routines within [from, to)", () => {
    const from = new Date("2026-06-01T00:00:00Z");
    const to = new Date("2026-06-08T00:00:00Z");

    const inside = calendarOccurrences(
      { ...base, crons: ["@once"], nextRunAt: new Date("2026-06-03T09:00:00Z") },
      from,
      to,
    );
    expect(inside).toHaveLength(1);
    expect(inside[0]!.startsAt.toISOString()).toBe("2026-06-03T09:00:00.000Z");

    expect(
      calendarOccurrences(
        { ...base, crons: ["@once"], nextRunAt: new Date("2026-06-08T00:00:00Z") },
        from,
        to,
      ),
    ).toEqual([]);

    expect(
      calendarOccurrences(
        {
          ...base,
          crons: ["@once"],
          nextRunAt: new Date("2026-06-03T09:00:00Z"),
          endsAt: new Date("2026-06-02T00:00:00Z"),
        },
        from,
        to,
      ),
    ).toEqual([]);

    expect(calendarOccurrences({ ...base, crons: ["@once"], nextRunAt: null }, from, to)).toEqual(
      [],
    );
  });

  it("projects daily and weekly routines and respects endsAt", () => {
    const from = new Date("2026-06-01T00:00:00Z");
    const to = new Date("2026-06-08T00:00:00Z");

    const daily = calendarOccurrences({ ...base, crons: ["0 9 * * *"] }, from, to);
    expect(daily).toHaveLength(7);
    expect(daily[0]!.startsAt.toISOString()).toBe("2026-06-01T09:00:00.000Z");
    expect(daily[6]!.startsAt.toISOString()).toBe("2026-06-07T09:00:00.000Z");

    const weekly = calendarOccurrences({ ...base, crons: ["30 14 * * 1"] }, from, to);
    expect(weekly).toHaveLength(1);
    expect(weekly[0]!.startsAt.toISOString()).toBe("2026-06-01T14:30:00.000Z");

    const ended = calendarOccurrences(
      { ...base, crons: ["0 9 * * *"], endsAt: new Date("2026-06-03T09:00:00Z") },
      from,
      to,
    );
    expect(ended).toHaveLength(3);
  });

  it("excludes inactive, event-triggered, and high-frequency routines", () => {
    const from = new Date("2026-06-01T00:00:00Z");
    const to = new Date("2026-06-08T00:00:00Z");

    expect(calendarOccurrences({ ...base, active: false, crons: ["0 9 * * *"] }, from, to)).toEqual(
      [],
    );
    expect(calendarOccurrences({ ...base, crons: [] }, from, to)).toEqual([]);
    expect(calendarOccurrences({ ...base, crons: ["*/15 * * * *"] }, from, to)).toEqual([]);
    expect(calendarOccurrences({ ...base, crons: ["0 * * * *"] }, from, to)).toEqual([]);
    expect(calendarOccurrences({ ...base, crons: ["0 */2 * * *"] }, from, to)).toEqual([]);
    expect(calendarOccurrences({ ...base, crons: ["0 9,17 * * *"] }, from, to)).toEqual([]);
    expect(calendarOccurrences({ ...base, crons: ["0 9-17 * * *"] }, from, to)).toEqual([]);
    // Combined crons that fire twice on the same day are excluded too.
    expect(calendarOccurrences({ ...base, crons: ["0 9 * * *", "0 17 * * *"] }, from, to)).toEqual(
      [],
    );
  });

  it("allows combined crons on disjoint days", () => {
    const from = new Date("2026-06-01T00:00:00Z");
    const to = new Date("2026-06-08T00:00:00Z");
    const occs = calendarOccurrences({ ...base, crons: ["0 9 * * 1", "0 10 * * 3"] }, from, to);
    expect(occs).toHaveLength(2);
    expect(occs[0]!.startsAt.toISOString()).toBe("2026-06-01T09:00:00.000Z");
    expect(occs[1]!.startsAt.toISOString()).toBe("2026-06-03T10:00:00.000Z");
  });

  it("counts a day interval from the next run instead of restarting each month", () => {
    const days = (from: string, to: string) =>
      calendarOccurrences(
        {
          ...base,
          crons: ["0 0 */3 * *"],
          timezone: "America/New_York",
          nextRunAt: new Date("2026-10-28T04:00:00Z"),
          createdAt: new Date("2026-10-20T12:00:00Z"),
        },
        new Date(from),
        new Date(to),
      ).map((occurrence) => occurrence.startsAt.toISOString());

    // Midnight in New York moves from 04:00Z to 05:00Z when the clocks go back on November 1.
    expect(days("2026-10-01T04:00:00Z", "2026-11-07T05:00:00Z")).toEqual([
      "2026-10-22T04:00:00.000Z",
      "2026-10-25T04:00:00.000Z",
      "2026-10-28T04:00:00.000Z",
      "2026-10-31T04:00:00.000Z",
      "2026-11-03T05:00:00.000Z",
      "2026-11-06T05:00:00.000Z",
    ]);
  });

  it("shows a run in the hour skipped by a clock change when the routine runs", () => {
    // New York skips 2:00 to 3:00 on March 14, 2027; a 2:30 routine runs at 3:00 that day.
    const occs = calendarOccurrences(
      { ...base, crons: ["30 2 * * *"], timezone: "America/New_York" },
      new Date("2027-03-13T05:00:00Z"),
      new Date("2027-03-16T04:00:00Z"),
    );
    expect(occs.map((occurrence) => occurrence.startsAt.toISOString())).toEqual([
      "2027-03-13T07:30:00.000Z",
      "2027-03-14T07:00:00.000Z",
      "2027-03-15T06:30:00.000Z",
    ]);
  });
});
