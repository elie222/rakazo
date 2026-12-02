import { expect, it } from "vitest";
import { firstAccountLink, validFirstAccountToken } from "./first-account-link.js";

it("expires first-account links after fifteen minutes", () => {
  const secret = "test-auth-secret";
  const now = 1_800_000_000_000;
  const link = firstAccountLink("https://example.test", secret, now);
  const token = new URLSearchParams(link.hash.slice(1)).get("setup")!;
  expect(validFirstAccountToken(secret, token, now + 14 * 60 * 1000)).toBe(true);
  expect(validFirstAccountToken(secret, token, now + 15 * 60 * 1000)).toBe(false);
});
