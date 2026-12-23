import { describe, expect, it } from "vitest";
import { buildStartsAtIso, defaultEventSlot } from "./calendar-event-draft";

describe("calendar event draft", () => {
  it("rolls past 23:00 into midnight of the next day", () => {
    const slot = defaultEventSlot(new Date(2026, 4, 31, 23, 30));
    expect(slot).toEqual({ day: "2026-06-01", time: "00:00" });
  });

  it("picks the next local hour on the same day before 23:00", () => {
    const slot = defaultEventSlot(new Date(2026, 4, 15, 14, 20));
    expect(slot).toEqual({ day: "2026-05-15", time: "15:00" });
  });

  it("keeps the selected year when building an event before year 100", () => {
    const iso = buildStartsAtIso("0099-12-31", "09:30", false);
    expect(iso).not.toBeNull();
    const start = new Date(iso!);
    expect(start.getFullYear()).toBe(99);
    expect(start.getHours()).toBe(9);
    expect(start.getMinutes()).toBe(30);
  });

  it("rejects out-of-range calendar dates such as February 31", () => {
    expect(buildStartsAtIso("2026-02-31", "09:00", false)).toBeNull();
    expect(buildStartsAtIso("2026-04-31", "09:00", true)).toBeNull();
    expect(buildStartsAtIso("not-a-date", "09:00", false)).toBeNull();
  });

  it("builds a valid ISO timestamp for valid local dates and times", () => {
    const iso = buildStartsAtIso("2026-06-15", "09:30", false);
    expect(iso).not.toBeNull();
    const parsed = new Date(iso!);
    expect(parsed.getFullYear()).toBe(2026);
    expect(parsed.getMonth()).toBe(5);
    expect(parsed.getDate()).toBe(15);
    expect(parsed.getHours()).toBe(9);
    expect(parsed.getMinutes()).toBe(30);
  });
});
