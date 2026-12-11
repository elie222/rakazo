import { t } from "@lingui/core/macro";
import type { ActionApprovalRule } from "@rakazo/contracts";
import { ALWAYS_ALLOW_BATCH_LABEL, ANY_SITE_RULE_VALUE } from "@rakazo/contracts";
import { approvalRuleLabel } from "@rakazo/core";

export function alwaysAllowActionLabel(label: string, site?: string): string {
  // The card's title names the site, and the short label keeps the buttons on one line.
  if (site) return t`Always allow`;
  if (label === ALWAYS_ALLOW_BATCH_LABEL) return t`Always allow these tools`;
  return t`Always allow this tool`;
}

/** The approval answer that saves an Always allow for every site. */
export function allowEverySiteLabel(): string {
  return t`Allow every site`;
}

/** A saved rule's name in the approval settings. */
export function approvalRuleTitle(rule: ActionApprovalRule): string {
  if (rule.matchKind === "site" && rule.matchValue === ANY_SITE_RULE_VALUE) return t`Every site`;
  return approvalRuleLabel(rule);
}
