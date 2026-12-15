import { expect, it } from "vitest";
import { timeZoneOffsets } from "./time-zone-offsets.js";

it("gives each zone the offset in force at the given instant", () => {
  const offsetAt = (iso: string, zone: string) =>
    timeZoneOffsets(new Date(iso)).find((entry) => entry.zone === zone)?.offsetMinutes;
  expect(offsetAt("2024-01-15T12:00:00Z", "America/New_York")).toBe(-300);
  expect(offsetAt("2024-07-15T12:00:00Z", "America/New_York")).toBe(-240);
  expect(offsetAt("2024-07-15T12:00:00Z", "Australia/Adelaide")).toBe(570);
  expect(offsetAt("2024-07-15T12:00:00Z", "UTC")).toBe(0);
  const withSaved = (saved: string) =>
    timeZoneOffsets(new Date("2024-01-15T12:00:00Z"), saved).find((entry) => entry.zone === saved);
  expect(withSaved("Etc/GMT+5")).toEqual({ zone: "Etc/GMT+5", offsetMinutes: -300 });
  expect(withSaved("Mars/Olympus_Mons")).toBeUndefined();
});
