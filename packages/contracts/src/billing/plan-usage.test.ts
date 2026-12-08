import { describe, expect, it } from "vitest";
import type { BillingStatus } from "./billing.js";
import { modelCreditsUsd } from "./billing.js";
import {
  PlanLimitsSchema,
  planNextResetAt,
  planRemainingPercent,
  planUsagePercent,
  planWindowRemainingPercent,
} from "./usage.js";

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
  it("computes remaining percentages and tightest window", () => {
    expect(planWindowRemainingPercent({ usedPercent: 42 })).toBe(58);
    expect(planWindowRemainingPercent({ usedPercent: 100 })).toBe(0);
    expect(
      planRemainingPercent({
        windows: [
          { period: "session", usedPercent: 25, resetsAt: null },
          { period: "week", usedPercent: 64, resetsAt: null },
        ],
      }),
    ).toBe(36);
    expect(planRemainingPercent({ windows: [] })).toBeNull();
  });

  it("picks the earliest future reset timestamp", () => {
    const now = Date.parse("2026-11-10T12:00:00Z");
    expect(
      planNextResetAt(
        {
          windows: [
            { period: "session", usedPercent: 40, resetsAt: "2026-11-10T11:00:00Z" },
            { period: "week", usedPercent: 60, resetsAt: "2026-11-14T00:00:00Z" },
            { period: "month", usedPercent: 10, resetsAt: "2026-11-11T00:00:00Z" },
          ],
        },
        now,
      ),
    ).toBe("2026-11-11T00:00:00Z");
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
