import { expect, it, vi } from "vitest";
import { auditExportPath, auditFilter } from "./audit-filter.js";

it("exports the same filters, including the entire last local day and literal actor punctuation", () => {
  const filter = auditFilter({
    actorLabel: " a+b@example.test ",
    action: "tool.call",
    outcome: "denied",
    from: "2026-03-07",
    through: "2026-03-08",
  });
  expect(filter).toEqual({
    actorLabel: "a+b@example.test",
    action: "tool.call",
    outcome: "denied",
    from: new Date(2026, 2, 7).toISOString(),
    to: new Date(2026, 2, 9).toISOString(),
  });
  expect(
    Object.fromEntries(new URL(auditExportPath(filter), "https://example.test").searchParams),
  ).toEqual(filter);
});

it("ends at the next midnight when the last day starts with a clock jump", () => {
  vi.stubEnv("TZ", "America/Santiago");
  try {
    expect(auditFilter({ through: "2024-09-08" }).to).toBe("2024-09-09T03:00:00.000Z");
  } finally {
    vi.unstubAllEnvs();
  }
});
