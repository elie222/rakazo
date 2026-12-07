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

  it("keeps accounts of parents alike only at the start apart", () => {
    const shared = "b".repeat(60);
    const first = accountSlug(`${shared}-one`, "Work");
    expect(first).not.toBe(accountSlug(`${shared}-two`, "Work"));
    expect(first.length).toBeLessThanOrEqual(64);
    expect(first).toBe(accountSlug(`${shared}-one`, "Work"));
  });

  it("gives the same label the same slug, so a repeated name is refused", () => {
    expect(accountSlug("gmail", "仕事")).toBe(accountSlug("gmail", " 仕事 "));
    expect(accountSlug("gmail", "仕事")).not.toBe(accountSlug("gmail", "個人"));
  });
});
