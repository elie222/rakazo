import { t } from "@lingui/core/macro";
import type { OrganizationPolicy } from "@rakazo/contracts";

export function organizationPolicyRows(policy: OrganizationPolicy) {
  const labels: Record<keyof OrganizationPolicy, string> = {
    allowGuests: t`Allow new guests`,
    allowPersonalMcp: t`Allow personal MCP servers`,
    allowCustomApis: t`Allow custom API connections`,
    allowPersonalPlugins: t`Allow personal plugins`,
    allowPersonalModels: t`Allow personal model connections`,
    allowNeverAsk: t`Allow Never ask mode`,
    allowPermanentApprovals: t`Allow permanent approvals`,
  };
  return (Object.keys(labels) as (keyof OrganizationPolicy)[])
    .filter((key) => typeof policy[key] === "boolean")
    .map((key) => ({ key, label: labels[key], allowed: policy[key] }));
}
