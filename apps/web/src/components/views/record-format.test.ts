import { afterEach, expect, it, vi } from "vitest";
import { fieldDateKey, localDateKey } from "./record-format";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("pads years before 1000 so date inputs accept the key", () => {
  const date = new Date(2000, 5, 15);
  date.setFullYear(999);
  expect(localDateKey(date)).toBe("0999-06-15");
});

it("gives the date input the viewer's day of a stored date", () => {
  vi.stubEnv("TZ", "Asia/Tokyo");
  expect(fieldDateKey("2026-12-01T20:00:00+00")).toBe("2026-12-02");
  expect(fieldDateKey("2026-04-31")).toBeNull();
  // Pacific/Apia skipped 2011-12-30; a stored date-only day is shown as stored.
  vi.stubEnv("TZ", "Pacific/Apia");
  expect(fieldDateKey("2011-12-30")).toBe("2011-12-30");
});
