import { usdToCredits } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { byokTierPriceCents, isUnifiedPlanPrice } from "./billing-configuration.js";
import { planAllowanceLotId, unifiedPlanAllowanceWindow } from "./plan-allowance.js";

describe("unifiedPlanAllowanceWindow", () => {
  it("uses the billing period directly for monthly subscriptions", () => {
    const start = new Date("2026-12-01T00:00:00.000Z");
    const end = new Date("2027-01-01T00:00:00.000Z");
    expect(
      unifiedPlanAllowanceWindow(start, end, "month", new Date("2026-12-15T00:00:00.000Z")),
    ).toEqual({ start, end });
  });

  it("rolls yearly subscriptions over on each monthly anniversary", () => {
    const start = new Date("2026-01-31T12:00:00.000Z");
    const end = new Date("2027-01-31T12:00:00.000Z");
    // Month 1: Jan 31 -> Feb 28
    expect(
      unifiedPlanAllowanceWindow(start, end, "year", new Date("2026-02-10T00:00:00.000Z")),
    ).toEqual({
      start: new Date("2026-01-31T12:00:00.000Z"),
      end: new Date("2026-02-28T12:00:00.000Z"),
    });
    // Month 2: Feb 28 -> Mar 31
    expect(
      unifiedPlanAllowanceWindow(start, end, "year", new Date("2026-03-10T00:00:00.000Z")),
    ).toEqual({
      start: new Date("2026-02-28T12:00:00.000Z"),
      end: new Date("2026-03-31T12:00:00.000Z"),
    });
  });

  it("returns null once the subscription period has ended", () => {
    const start = new Date("2026-11-01T00:00:00.000Z");
    const end = new Date("2026-12-01T00:00:00.000Z");
    expect(
      unifiedPlanAllowanceWindow(start, end, "month", new Date("2026-12-02T00:00:00.000Z")),
    ).toBeNull();
  });
});

describe("unified plan pricing and credits helpers", () => {
  it("distinguishes unified plans from retired legacy BYOK prices", () => {
    expect(isUnifiedPlanPrice("standard", "month", 1500)).toBe(false);
    expect(isUnifiedPlanPrice("standard", "year", 14400)).toBe(false);
    expect(isUnifiedPlanPrice("pro", "month", 4900)).toBe(false);
    expect(isUnifiedPlanPrice("standard", "month", byokTierPriceCents("standard", "month"))).toBe(
      true,
    );
    expect(isUnifiedPlanPrice("ultra", "year", byokTierPriceCents("ultra", "year"))).toBe(true);
  });

  it("converts internal dollar tariff balances into abstract credits", () => {
    expect(usdToCredits(2)).toBe(200);
    expect(usdToCredits(0.75)).toBe(75);
    expect(planAllowanceLotId("sub_1", new Date("2026-12-01T00:00:00.000Z"))).toBe(
      "plan:sub_1:2026-12-01T00:00:00.000Z",
    );
  });
});
