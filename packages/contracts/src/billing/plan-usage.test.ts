import { describe, expect, it } from "vitest";
import type { BillingStatus } from "./billing.js";
import { creditsExhausted, modelCreditsUsd } from "./billing.js";
import { PlanLimitsSchema, planUsagePercent, planWindowRemainingPercent } from "./usage.js";

describe("modelCreditsUsd", () => {
  const status = (overrides: Partial<BillingStatus>) => overrides as BillingStatus;

  it("hides credits from members who only run on their own plans", () => {
    expect(modelCreditsUsd(null)).toBeNull();
    expect(modelCreditsUsd(status({ funding: "byok", balanceUsd: 0 }))).toBeNull();
    expect(modelCreditsUsd(status({ funding: null }))).toBeNull();
  });

  it("shows a credit plan's balance, even when it is spent, and a balance left after switching", () => {
    expect(modelCreditsUsd(status({ funding: "credits", balanceUsd: 0 }))).toBe(0);
    expect(modelCreditsUsd(status({ funding: "byok", balanceUsd: 4.5 }))).toBe(4.5);
  });
});

describe("creditsExhausted", () => {
  const status = (overrides: Partial<BillingStatus>) => overrides as BillingStatus;

  it("reports plan exhaustion only when monthly usage is 100% and no extra credits remain", () => {
    expect(
      creditsExhausted(
        status({
          planUsage: {
            usedPercent: 100,
            resetsAt: "2027-01-01T00:00:00Z",
            extraCredits: 0,
            extraUsd: 0,
          },
        }),
      ),
    ).toBe("plan");
    expect(
      creditsExhausted(
        status({
          planUsage: {
            usedPercent: 100,
            resetsAt: "2027-01-01T00:00:00Z",
            extraCredits: 500,
            extraUsd: 5,
          },
        }),
      ),
    ).toBeNull();
    expect(
      creditsExhausted(
        status({
          planUsage: {
            usedPercent: 85,
            resetsAt: "2027-01-01T00:00:00Z",
            extraCredits: 0,
            extraUsd: 0,
          },
        }),
      ),
    ).toBeNull();
  });

  it("reports credit exhaustion for zero-balance credit plans, not BYOK accounts", () => {
    expect(creditsExhausted(status({ funding: "credits", balanceUsd: 0 }))).toBe("credits");
    expect(creditsExhausted(status({ funding: "credits", balanceUsd: 2.5 }))).toBeNull();
    expect(creditsExhausted(status({ funding: "byok", balanceUsd: 0 }))).toBeNull();
  });
});

describe("planUsagePercent", () => {
  it("is the subscription with the most room, judged by its fullest window", () => {
    expect(planUsagePercent([])).toBeNull();
    expect(
      planUsagePercent([
        {
          credentialId: "a",
          name: "A",
          label: "A",
          windows: [
            { period: "session", usedPercent: 12, resetsAt: null },
            { period: "week", usedPercent: 64, resetsAt: null },
          ],
        },
        {
          credentialId: "b",
          name: "B",
          label: "B",
          windows: [{ period: "session", usedPercent: 93, resetsAt: null }],
        },
        {
          credentialId: "c",
          name: "C",
          label: "C",
          status: "unavailable",
          fetchedAt: null,
          windows: [],
        },
      ]),
    ).toBe(64);
    expect(
      planUsagePercent([
        {
          credentialId: "c",
          name: "C",
          label: "C",
          status: "unavailable",
          fetchedAt: null,
          windows: [],
        },
      ]),
    ).toBeNull();
  });
});

describe("remaining allowance helpers and schema", () => {
  it("computes remaining percentages clamped to 0..100", () => {
    expect(planWindowRemainingPercent({ usedPercent: 42 })).toBe(58);
    expect(planWindowRemainingPercent({ usedPercent: 100 })).toBe(0);
    expect(planWindowRemainingPercent({ usedPercent: 0 })).toBe(100);
  });

  it("requires at least one window unless status is unavailable", () => {
    expect(
      PlanLimitsSchema.safeParse({
        credentialId: "c1",
        name: "Claude",
        label: "Claude",
        status: "unavailable",
        fetchedAt: null,
        windows: [],
      }).success,
    ).toBe(true);
    expect(
      PlanLimitsSchema.safeParse({
        credentialId: "c1",
        name: "Claude",
        label: "Claude",
        status: "ok",
        windows: [],
      }).success,
    ).toBe(false);
  });
});
