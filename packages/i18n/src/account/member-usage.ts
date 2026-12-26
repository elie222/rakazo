import { i18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import type { OrganizationMember, OrganizationMembers } from "@rakazo/contracts";
import type { MemberFilter } from "@rakazo/core";
import { accountDisplay, filterOrganizationMembers } from "@rakazo/core";

function memberUsageSummary(usage: NonNullable<OrganizationMember["monthlyUsage"]>) {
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

export function organizationMemberView(
  members: OrganizationMembers | null | undefined,
  search: string,
  filter: MemberFilter,
) {
  const canManage = members?.canManage === true;
  const visible = filterOrganizationMembers(members, search, filter);
  const usageRows = canManage
    ? visible.members.flatMap((member) => {
        const usage = member.monthlyUsage;
        if (!usage) return [];
        return [
          {
            userId: member.userId,
            name: accountDisplay(member, member.email).label,
            usage,
            summary: memberUsageSummary(usage),
          },
        ];
      })
    : [];

  const filters: { id: MemberFilter; title: string }[] = [
    { id: "all", title: t`Everyone` },
    { id: "owner", title: t`Owner` },
    { id: "admin", title: t`Admin` },
    { id: "member", title: t`Member` },
  ];
  if (canManage) {
    filters.push({ id: "guest", title: t`Guest` }, { id: "invited", title: t`Invited` });
  }
  return {
    canManage,
    visible,
    filters,
    selected: filters.find((option) => option.id === filter),
    usageRows,
  };
}
