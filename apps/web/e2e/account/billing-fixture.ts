import type { Route } from "@playwright/test";
import type { BillingStatus } from "@rakazo/contracts";

export const price = {
  amount: 1200,
  currency: "usd",
  interval: "month",
  intervalCount: 1,
} as const;

export function billingStatus(overrides: Partial<BillingStatus>): BillingStatus {
  return {
    access: false,
    canManage: true,
    trialAvailable: true,
    trialDays: 7,
    state: "none",
    price,
    seats: 1,
    trialEndsAt: null,
    currentPeriodEndsAt: null,
    cancelAtPeriodEnd: false,
    hasCustomer: false,
    ...overrides,
  };
}

export async function enableBilling(
  route: Route,
  path: "me" | "bootstrap",
  account: Record<string, unknown> = {},
) {
  const response = await route.fetch();
  const body = (await response.json()) as { json?: Record<string, unknown> };
  const me = path === "me" ? body.json : (body.json?.me as Record<string, unknown> | undefined);
  if (me) Object.assign(me, { billingEnabled: true }, account);
  await route.fulfill({ response, json: body });
}
