import { describe, expect, it } from "vitest";
import {
  emailMatchesAllowedDomains,
  normalizeAllowedDomain,
  parseAllowedDomains,
} from "./organization-domains.js";

describe("normalizeAllowedDomain", () => {
  it("lowercases, trims and drops one leading @", () => {
    expect(normalizeAllowedDomain("  @Example.COM ")).toBe("example.com");
    expect(normalizeAllowedDomain("mail.example.co.uk")).toBe("mail.example.co.uk");
  });

  it.each([
    "",
    "   ",
    "@@example.com",
    "user@example.com",
    "*.example.com",
    "https://example.com",
    "example.com/path",
    "exa mple.com",
    "localhost",
    "-example.com",
    "example-.com",
    ".example.com",
    "example.com.",
    "example..com",
    "messaging.invalid",
    `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}`,
    `${"a".repeat(64)}.com`,
  ])("refuses %j", (raw) => {
    expect(normalizeAllowedDomain(raw)).toBeNull();
  });
});

describe("parseAllowedDomains", () => {
  it("keeps the first of each domain in order and lists what is not a domain", () => {
    expect(parseAllowedDomains(["b.com", "@A.com", "a.com", " ", "*.c.com", "B.COM"])).toEqual({
      domains: ["b.com", "a.com"],
      invalid: [" ", "*.c.com"],
    });
  });
});

describe("emailMatchesAllowedDomains", () => {
  it("lets anyone in when nothing is listed", () => {
    expect(emailMatchesAllowedDomains("anyone@anywhere.test", [])).toBe(true);
  });

  it("matches only the whole domain, never a subdomain or a look-alike", () => {
    const allowed = ["example.com"];
    expect(emailMatchesAllowedDomains(" Ada@EXAMPLE.com ", allowed)).toBe(true);
    for (const email of [
      "ada@mail.example.com",
      "ada@notexample.com",
      "ada@example.com.evil.test",
      "ada@example.co",
      "ada@evil.test@example.com",
      "@example.com",
      "example.com",
    ])
      expect(emailMatchesAllowedDomains(email, allowed), email).toBe(false);
  });
});
