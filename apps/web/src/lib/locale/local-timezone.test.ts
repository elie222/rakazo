import { describe, expect, it } from "vitest";

import { timezoneOptions } from "./local-timezone.js";

describe("timezoneOptions", () => {
  it("always offers UTC and the current zone, sorted", () => {
    const zones = timezoneOptions("Etc/GMT+5").map((option) => option.value);
    expect(zones).toContain("UTC");
    expect(zones).toContain("Etc/GMT+5");
    expect(zones).toEqual([...zones].sort((a, b) => a.localeCompare(b)));
  });

  it("offers the server's zones with the offsets the server applies", () => {
    const options = timezoneOptions("US/Pacific", [
      { zone: "America/Los_Angeles", offsetMinutes: -480 },
      { zone: "Asia/Kolkata", offsetMinutes: 330 },
      { zone: "US/Pacific", offsetMinutes: -480 },
      { zone: "UTC", offsetMinutes: 0 },
    ]);
    expect(options).toEqual([
      { value: "America/Los_Angeles", label: "America/Los Angeles (UTC-08:00)" },
      { value: "Asia/Kolkata", label: "Asia/Kolkata (UTC+05:30)" },
      { value: "US/Pacific", label: "US/Pacific (UTC-08:00)" },
      { value: "UTC", label: "UTC" },
    ]);
  });

  it("leaves out a zone this runtime cannot use and offers its own names beside the rest", () => {
    const options = timezoneOptions("UTC", [
      { zone: "Mars/Olympus_Mons", offsetMinutes: 60 },
      { zone: "Asia/Tokyo", offsetMinutes: 540 },
    ]);
    const labels = options.map((option) => option.label);
    expect(labels).not.toContain("Mars/Olympus Mons (UTC+01:00)");
    expect(labels).toContain("Asia/Tokyo (UTC+09:00)");
    expect(labels).toContain("Europe/Paris");
  });
});
