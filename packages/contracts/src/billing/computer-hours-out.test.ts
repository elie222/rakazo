import { describe, expect, it } from "vitest";
import type { BillingStatus } from "./billing.js";
import { computerHoursOut } from "./billing.js";

const status = (overrides: Partial<BillingStatus>) => overrides as BillingStatus;

describe("computerHoursOut", () => {
  it("names the trial's smaller allowance while trialing", () => {
    expect(computerHoursOut(status({ state: "trialing", cancelAtPeriodEnd: false }))).toBe("trial");
    expect(computerHoursOut(status({ state: "trialing", cancelAtPeriodEnd: true }))).toBe(
      "cancelled_trial",
    );
  });

  it("names the plan's own computer limit when it is spent this period", () => {
    expect(
      computerHoursOut(
        status({
          state: "active",
          usedUpKinds: [{ kind: "computer", resetsAt: "2030-01-01T00:00:00.000Z" }],
        }),
      ),
    ).toBe("plan");
  });

  it("names the credits that pay for computer time when they ran out elsewhere", () => {
    expect(computerHoursOut(status({ state: "active", funding: "credits", balanceUsd: 0 }))).toBe(
      "credits",
    );
    expect(
      computerHoursOut(
        status({
          state: "active",
          planUsage: {
            usedPercent: 100,
            resetsAt: "2030-01-01T00:00:00.000Z",
            extraCredits: 0,
            extraUsd: 0,
          },
        }),
      ),
    ).toBe("credits_plan");
  });

  it("keeps the plan's hours when credits are not what ran out", () => {
    // An own-key plan's monthly computer hours are spent without a credit balance being involved.
    expect(computerHoursOut(status({ state: "active", funding: "byok", balanceUsd: 0 }))).toBe(
      "plan",
    );
    // Included usage left, so nothing yet names credits as the cause.
    expect(
      computerHoursOut(
        status({
          state: "active",
          planUsage: {
            usedPercent: 40,
            resetsAt: "2030-01-01T00:00:00.000Z",
            extraCredits: 0,
            extraUsd: 0,
          },
        }),
      ),
    ).toBe("plan");
  });
});
