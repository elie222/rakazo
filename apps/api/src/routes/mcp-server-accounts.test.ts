import { describe, expect, it } from "vitest";
import { accountSlug } from "./mcp-server-accounts.js";

describe("accountSlug", () => {
  it("never repeats the parent's slug", () => {
    expect(accountSlug("gmail", "Work")).toBe("gmail-work");
    const full = "a".repeat(64);
    for (const label of ["Work", "仕事"]) {
      const slug = accountSlug(full, label);
      expect(slug).not.toBe(full);
      expect(slug.length).toBeLessThanOrEqual(64);
    }
  });
});
