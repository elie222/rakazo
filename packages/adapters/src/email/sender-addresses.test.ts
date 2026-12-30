import { describe, expect, it } from "vitest";
import {
  confirmSenderAddress,
  emailDomain,
  isConfirmedOwnerSender,
  removeSenderAddress,
  verifySenderDkimDomain,
} from "./sender-addresses.js";

describe("owner secondary sender addresses", () => {
  it("normalizes and validates email domains", () => {
    expect(emailDomain("  Alice@Example.COM ")).toBe("example.com");
    expect(emailDomain("not-an-email")).toBeNull();
    expect(emailDomain("a@b@c.com")).toBeNull();
  });

  it("requires exact DKIM domain match against the From domain", () => {
    expect(verifySenderDkimDomain("work@acme.org", "ACME.ORG.")).toBe(true);
    expect(verifySenderDkimDomain("work@acme.org", "evil.example")).toBe(false);
    expect(verifySenderDkimDomain("work@acme.org", null)).toBe(false);
  });

  it("accepts only the primary email or confirmed secondary addresses", () => {
    const secondary = [
      { email: "work@acme.org", confirmedAt: "2026-12-29T00:00:00.000Z" },
      { email: "pending@acme.org", confirmedAt: null },
    ];
    expect(isConfirmedOwnerSender("alice@personal.test", "alice@personal.test", secondary)).toBe(
      true,
    );
    expect(isConfirmedOwnerSender("WORK@ACME.ORG", "alice@personal.test", secondary)).toBe(true);
    expect(isConfirmedOwnerSender("pending@acme.org", "alice@personal.test", secondary)).toBe(
      false,
    );
    expect(isConfirmedOwnerSender("stranger@acme.org", "alice@personal.test", secondary)).toBe(
      false,
    );
  });

  it("confirms and removes secondary addresses immutably", () => {
    const initial = [
      { email: "pending@acme.org", confirmedAt: null },
      { email: "keep@acme.org", confirmedAt: "2026-12-01T00:00:00.000Z" },
    ];
    const confirmed = confirmSenderAddress(initial, "PENDING@acme.org", "2026-12-30T00:00:00.000Z");
    expect(confirmed[0]?.confirmedAt).toBe("2026-12-30T00:00:00.000Z");
    expect(initial[0]?.confirmedAt).toBeNull();

    const removed = removeSenderAddress(confirmed, "keep@acme.org");
    expect(removed).toEqual([
      { email: "pending@acme.org", confirmedAt: "2026-12-30T00:00:00.000Z" },
    ]);
  });
});
