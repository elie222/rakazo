import { DaytonaRateLimitError } from "@daytona/sdk";
import { describe, expect, it } from "vitest";
import { daytonaRateLimitError } from "./daytona-rate-limit.js";

describe("daytonaRateLimitError", () => {
  it("reads Retry-After case-insensitively from plain header objects", async () => {
    const error = new DaytonaRateLimitError("Too many requests", 429, { "Retry-After": "12" });
    const mapped = await daytonaRateLimitError(error);
    expect(mapped?.retryAfterMs).toBe(12_000);
  });
});
