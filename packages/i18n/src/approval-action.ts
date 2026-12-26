import { t } from "@lingui/core/macro";
import type { ToolApprovalValue } from "@rakazo/contracts";
import { ALWAYS_ALLOW_BATCH_LABEL, ALWAYS_ALLOW_COMMANDS_LABEL } from "@rakazo/contracts";

export function alwaysAllowActionLabel(label: string, site?: string): string {
  // The card's title names the site, and the short label keeps the buttons on one line.
  if (label === "Allow recipients for this bot") return t`Allow recipients for this bot`;
  if (site) return t`Always allow`;
  if (label === ALWAYS_ALLOW_BATCH_LABEL) return t`Always allow these tools`;
  if (label === ALWAYS_ALLOW_COMMANDS_LABEL) return t`Always allow these commands`;
  if (label.startsWith("Always allow ") && label !== "Always allow this tool") return label;
  return t`Always allow this tool`;
}

/** The approval answer that saves an Always allow for every site. */
export function allowEverySiteLabel(): string {
  return t`Allow every site`;
}

export function toolApprovalSource(source: string, provider?: string) {
  return provider
    ? t`${source} · Approval required by ${provider}`
    : t`Approval requested by ${source}`;
}

/** Keep broad grants and denial unmistakable even when a server supplies misleading labels. */
export function toolApprovalLabel(value: ToolApprovalValue) {
  switch (value) {
    case "ALLOW_ONCE":
      return t`Allow once`;
    case "ALLOW_TOOL_ALWAYS":
      return t`Always allow this tool`;
    case "DENY_ONCE":
      return t`Deny`;
    case "ALLOW_RESOURCE_ALWAYS":
      return t`Always allow for these items`;
    case "ALLOW_OWNER_ALWAYS":
      return t`Always allow for these owners`;
    case "ALLOW_AUDIENCE_ALWAYS":
      return t`Always allow for these recipients`;
  }
}
