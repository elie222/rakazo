import { i18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import type { OrganizationMember } from "@rakazo/contracts";

export function memberUsageSummary(usage: NonNullable<OrganizationMember["monthlyUsage"]>) {
  const money = new Intl.NumberFormat(i18n.locale || "en", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 6,
  });
  const { calls, unpriced } = usage;
  const tokens = usage.tokens.toLocaleString(i18n.locale || "en");
  const measured = money.format(usage.measuredUsd);
  const estimated = money.format(usage.estimatedUsd);
  const held = money.format(usage.reservedUsd);
  const spent = money.format(usage.settledUsd);
  const limit = usage.budgetCents === null ? t`No limit` : money.format(usage.budgetCents / 100);
  const activity = usage.missingTokens
    ? t`Calls: ${calls}, known tokens: ${tokens}`
    : t`Calls: ${calls}, tokens: ${tokens}`;
  const costs = t`Measured: ${measured}, estimated: ${estimated}`;
  const credits = usage.reservedUsd
    ? t`Credits: ${spent}, held: ${held}, budget: ${limit}`
    : t`Credits: ${spent}, budget: ${limit}`;
  return [activity, costs, unpriced ? t`Unpriced calls: ${unpriced}` : null, credits]
    .filter(Boolean)
    .join("\n");
}
