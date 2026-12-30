import { describe, expect, it } from "vitest";
import {
  compileSubjectRegex,
  MAX_SUBJECT_REGEX_LENGTH,
  matchesEmailTriggerFilter,
  matchesSenderAllowlist,
  parseSenderAllowlist,
} from "./email-trigger-filter.js";

describe("parseSenderAllowlist and matchesSenderAllowlist", () => {
  it("parses comma/newline separated lists and deduplicates case-insensitively", () => {
    expect(parseSenderAllowlist("Alice@Example.com, *@trusted.org\n alice@example.com,  ")).toEqual(
      ["alice@example.com", "*@trusted.org"],
    );
  });

  it("matches exact addresses, domain wildcards, and empty allowlists", () => {
    const allowlist = ["alice@example.com", "*@trusted.org", "@company.test"];
    expect(matchesSenderAllowlist("ALICE@example.com", allowlist)).toBe(true);
    expect(matchesSenderAllowlist("alerts@trusted.org", allowlist)).toBe(true);
    expect(matchesSenderAllowlist("ops@company.test", allowlist)).toBe(true);
    expect(matchesSenderAllowlist("evil@untrusted.org", allowlist)).toBe(false);
    expect(matchesSenderAllowlist("anyone@anywhere.test", [])).toBe(true);
  });
});

describe("compileSubjectRegex", () => {
  it("supports empty patterns and leading (?i) inline flag", () => {
    expect(compileSubjectRegex(undefined)).toBeNull();
    expect(compileSubjectRegex("   ")).toBeNull();
    const regex = compileSubjectRegex("(?i)^\\[invoice\\] (#\\d+)");
    expect(regex?.test("[INVOICE] #42")).toBe(true);
  });

  it("rejects invalid syntax and oversized patterns", () => {
    expect(() => compileSubjectRegex("[unclosed")).toThrow(/Invalid subject regex/);
    expect(() => compileSubjectRegex("a".repeat(MAX_SUBJECT_REGEX_LENGTH + 1))).toThrow(
      /must not exceed/,
    );
  });
});

describe("matchesEmailTriggerFilter", () => {
  it("requires both sender and subject rules to match and returns capture groups", () => {
    const rule = {
      senders: ["billing@stripe.com", "*@aws.com"],
      subjectRegex: "(?i)^\\[(invoice|receipt)\\]\\s+(.+)$",
    };
    expect(
      matchesEmailTriggerFilter(
        { sender: "invoices@aws.com", subject: "[Invoice] May 2026" },
        rule,
      ),
    ).toEqual({
      matched: true,
      captures: ["Invoice", "May 2026"],
    });
    expect(
      matchesEmailTriggerFilter({ sender: "spam@evil.com", subject: "[Invoice] May 2026" }, rule),
    ).toEqual({ matched: false, captures: [] });
    expect(
      matchesEmailTriggerFilter(
        { sender: "billing@stripe.com", subject: "Weekly newsletter" },
        rule,
      ),
    ).toEqual({ matched: false, captures: [] });
  });
});
