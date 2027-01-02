import type { BillingStatus } from "@rakazo/contracts";
import { computerHoursOut } from "@rakazo/contracts";
import { MODEL_SIGN_IN_EXPIRED_ERROR, normalizeRunError } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import {
  computerHoursOutCopy,
  runErrorActionLabel,
  runErrorDiagnostic,
} from "./run-error-presentation";

function parseRunDiagnostic(raw: string, locale: string, now = Date.now()) {
  return runErrorDiagnostic(normalizeRunError(raw, undefined, locale, now), locale);
}

describe("readable provider diagnostics", () => {
  it.each(["", "403: "])("parses JSON with prefix %s", (prefix) => {
    const result = parseRunDiagnostic(
      `${prefix}{"status":403,"error":{"message":"Weekly key limit exceeded","metadata":{"reset_at":"2026-10-21T00:00:00Z"}}}`,
      "en",
      Date.parse("2026-10-20T00:00:00Z"),
    );
    expect(result).toMatchObject({
      status: "403",
      message: "Weekly key limit exceeded",
      limit: "weekly",
    });
    expect(result.resets).toContain("2026");
    expect(Object.values(result).join(" ")).not.toMatch(/[{}"]/);
  });
  it.each([
    '403: {"message": "Broken diagnostic',
    'Plain "quoted" message {without JSON}',
    '["invalid envelope"]',
  ])("strips JSON punctuation from malformed or unsupported input: %s", (raw) => {
    expect(parseRunDiagnostic(raw, "en").message).not.toMatch(/[{}[\]"]/);
  });
  it("does not render JSON punctuation embedded in a provider message", () => {
    expect(
      parseRunDiagnostic(
        JSON.stringify({ message: 'The {weekly} limit for "key" was reached' }),
        "en",
      ).message,
    ).toBe("The weekly limit for key was reached");
  });
});

describe("the one recovery action", () => {
  it.each([
    ['402: {"message":"You have no credits remaining."}', "Change model"],
    ['403: {"type":"FreeTierError","message":"Only usable inside its own app."}', "Change model"],
    ['404: {"message":"Model example-model does not exist"}', "Change model"],
    ['401: {"message":"Invalid API key"}', "Replace key"],
    [
      '403: {"message":"Key limit exceeded (weekly limit)","metadata":{"limit_source":"openrouter_key_limit"}}',
      "Add model",
    ],
    [MODEL_SIGN_IN_EXPIRED_ERROR, "Sign in again"],
    ["Request timed out.", null],
    ['429: {"message":"Too many requests"}', null],
  ])("labels %s", (details, label) => {
    expect(runErrorActionLabel(normalizeRunError(details))).toBe(label);
  });
});

describe("computer hours out", () => {
  it.each([
    ["trialing", false, "Your trial's computer hours are used up.", "Start plan now"],
    ["trialing", true, "Cancelled trials have no computer hours.", "Renew plan"],
    ["active", false, "This month's computer hours are used up.", "Upgrade"],
  ] as const)("names why a %s plan (cancelling: %s) ran out", (state, cancel, summary, action) => {
    const status = { state, cancelAtPeriodEnd: cancel } as BillingStatus;
    expect(computerHoursOutCopy(computerHoursOut(status))).toEqual({ summary, action });
  });

  it.each([
    [
      { funding: "credits", balanceUsd: 0 },
      "You're out of Rakazo credits, which pay for computer time.",
      "Add credits",
    ],
    [
      {
        planUsage: {
          usedPercent: 100,
          resetsAt: "2030-01-01T00:00:00.000Z",
          extraCredits: 0,
          extraUsd: 0,
        },
      },
      "You're out of this month's included usage, which pays for computer time.",
      "Manage billing",
    ],
  ] as const)("names the credits that pay for computer time: %s", (billing, summary, action) => {
    const status = { state: "active", cancelAtPeriodEnd: false, ...billing } as BillingStatus;
    expect(computerHoursOutCopy(computerHoursOut(status))).toEqual({ summary, action });
  });

  it("leaves the headline to explain spent hours", () => {
    const error = normalizeRunError("No computer hours left.");
    expect(error.recovery).toBe("plan");
    expect(runErrorActionLabel(error)).toBeNull();
  });
});
