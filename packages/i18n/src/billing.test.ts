import { i18n } from "@lingui/core";
import type { BillingStatus } from "@rakazo/contracts";
import { usageModelKey } from "@rakazo/core/usage-model-labels";
import { beforeAll, expect, it } from "vitest";
import { messages as french } from "../locales/fr/messages.po";
import {
  billingDateLabel,
  customUsageNote,
  formatBillingAmount,
  formatBillingDate,
  formatBillingPrice,
  formatMonthlyPrice,
  formatResetWait,
} from "./billing.js";

beforeAll(() => {
  i18n.activate("en");
});

it("explains current names only for usage rows with a display name", () => {
  const row = { provider: "openai-compatible", model: "local-1" };
  const names = new Map([[usageModelKey(row), row.model]]);
  expect(customUsageNote([row], names)).toBeUndefined();
  names.set(usageModelKey(row), "Local Chat");
  expect(customUsageNote([row], names)).toContain("current names");
});

it("shows whole prices without cents and others with them", () => {
  expect(formatBillingAmount(1200, "usd", "en")).toBe("$12");
  expect(formatBillingAmount(1250, "usd", "en")).toBe("$12.50");
});

it("shows a price with its period", () => {
  const price = { amount: 1200, currency: "usd", interval: "month", intervalCount: 1 } as const;
  expect(formatBillingPrice(price, "en")).toBe("$12 / month");
  expect(formatBillingPrice({ ...price, interval: "week", intervalCount: 2 }, "en")).toBe(
    "$12 / 2 weeks",
  );
});

it("labels the next billing date", () => {
  const at = "2026-12-02T12:00:00Z";
  const status = {
    state: "active",
    trialEndsAt: null,
    currentPeriodEndsAt: at,
    cancelAtPeriodEnd: false,
  } as BillingStatus;
  const day = formatBillingDate(at, "en");
  expect(day).toBe("Dec 2, 2026");
  expect(billingDateLabel(status, "en")).toBe(`Renews ${day}`);
  expect(billingDateLabel({ ...status, cancelAtPeriodEnd: true }, "en")).toBe(`Ends ${day}`);
  expect(billingDateLabel({ ...status, state: "paused" }, "en")).toBeNull();
});

it("formats a future reset wait in a single localized unit", () => {
  const now = Date.parse("2026-11-10T12:00:00Z");
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
  expect(formatResetWait(at(1), now)).toBe("1 minute");
  expect(formatResetWait(at(50), now)).toBe("50 minutes");
  expect(formatResetWait(at(60), now)).toBe("1 hour");
  expect(formatResetWait(at(12 * 60 + 35), now)).toBe("12 hours");
  expect(formatResetWait(at(24 * 60), now)).toBe("1 day");
  expect(formatResetWait(at(6 * 24 * 60 + 14 * 60), now)).toBe("6 days");
  expect(formatResetWait(at(-5), now)).toBe("");
  expect(formatResetWait(null, now)).toBe("");
});

it("finds the existing translations in the shared catalog", () => {
  i18n.load("fr", french);
  i18n.activate("fr");
  try {
    const price = { amount: 1200, currency: "usd", interval: "month", intervalCount: 1 } as const;
    expect(formatBillingPrice(price, "fr")).toMatch(/ \/ mois$/);
    expect(formatMonthlyPrice(1200, "fr")).toMatch(/ \/ mois$/);
    const status = {
      state: "active",
      trialEndsAt: null,
      currentPeriodEndsAt: "2026-12-02T12:00:00Z",
      cancelAtPeriodEnd: false,
    } as BillingStatus;
    expect(billingDateLabel(status, "fr")).toMatch(/^Renouvellement le /);
  } finally {
    i18n.activate("en");
  }
});
