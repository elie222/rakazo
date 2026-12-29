import { describe, expect, it } from "vitest";
import { providerQuotaResetAt } from "./runs.js";

describe("providerQuotaResetAt", () => {
  const now = Date.parse("2026-10-30T12:00:00Z");
  const tomorrow = Date.parse("2026-10-31T00:00:00Z");
  const body = (headers: Record<string, string>) =>
    `429 ${JSON.stringify({ error: { message: "Rate limit exceeded: free-models-per-day", code: 429, metadata: { headers } } })}`;

  it.each([
    ["a provider reset time", JSON.stringify({ error: { resets_at: tomorrow / 1000 } }), tomorrow],
    [
      "a provider reset delay",
      JSON.stringify({ error: { resets_in_seconds: 7200 } }),
      now + 7_200_000,
    ],
    ["an epoch in milliseconds", body({ "X-RateLimit-Reset": String(tomorrow) }), tomorrow],
    ["an epoch in seconds", body({ "X-RateLimit-Reset": String(tomorrow / 1000) }), tomorrow],
    ["a Retry-After in seconds", body({ "Retry-After": "7200" }), now + 7_200_000],
    [
      "a header copied into an envelope",
      JSON.stringify({ primaryError: body({ "X-RateLimit-Reset": String(tomorrow) }) }),
      tomorrow,
    ],
  ])("reads %s", (_label, text, expected) => {
    expect(providerQuotaResetAt(text, now)).toBe(expected);
  });

  it.each([
    ["a reset within the hour", body({ "X-RateLimit-Reset": String(now + 60_000) })],
    ["a reset in the past", body({ "X-RateLimit-Reset": String(now - 60_000) })],
    ["a short Retry-After", body({ "Retry-After": "30" })],
    ["no reset", '429: {"message":"Rate limit reached"}'],
  ])("ignores %s", (_label, text) => {
    expect(providerQuotaResetAt(text, now)).toBeUndefined();
  });
});
