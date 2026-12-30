import { describe, expect, it } from "vitest";
import {
  formatRegionalPreview,
  normalizeRegionalFormatPreference,
  resolveRegionalFormatLocale,
} from "./regional-format.js";

describe("regional format preferences", () => {
  it("normalizes app, device, canonical BCP-47 tags, and invalid values", () => {
    expect(normalizeRegionalFormatPreference(undefined)).toBe("app");
    expect(normalizeRegionalFormatPreference("")).toBe("app");
    expect(normalizeRegionalFormatPreference(" APP ")).toBe("app");
    expect(normalizeRegionalFormatPreference("Device")).toBe("device");
    expect(normalizeRegionalFormatPreference("da_dk")).toBe("da-DK");
    expect(normalizeRegionalFormatPreference("en-gb")).toBe("en-GB");
    expect(normalizeRegionalFormatPreference("not a locale!!!")).toBe("app");
  });

  it("resolves formatting locale independently from the app UI language", () => {
    expect(
      resolveRegionalFormatLocale({
        preference: "app",
        appLocale: "en",
        deviceLocale: "da-DK",
      }),
    ).toBe("en");

    expect(
      resolveRegionalFormatLocale({
        preference: "device",
        appLocale: "en",
        deviceLocale: "da_dk",
      }),
    ).toBe("da-DK");

    expect(
      resolveRegionalFormatLocale({
        preference: "device",
        appLocale: "en",
        deviceLocale: "not a locale!!!",
      }),
    ).toBe("en");

    expect(
      resolveRegionalFormatLocale({
        preference: "da-DK",
        appLocale: "en",
        deviceLocale: "en-US",
      }),
    ).toBe("da-DK");
  });

  it("formats a date, time, and decimal number preview for the chosen locale", () => {
    const preview = formatRegionalPreview("da-DK", {
      date: new Date("2026-11-21T15:30:00Z"),
      timeZone: "UTC",
      number: 1234.5,
    });
    expect(preview.date).toBe("21.11.2026");
    expect(preview.time).toBe("15.30");
    expect(preview.number).toBe("1.234,50");
  });
});
