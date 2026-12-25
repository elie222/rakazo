import { t } from "@lingui/core/macro";
import type { ActionApprovalRule, ToolApprovalValue } from "@rakazo/contracts";
import {
  ALWAYS_ALLOW_BATCH_LABEL,
  ANY_SITE_RULE_VALUE,
  isUserComputerToolName,
} from "@rakazo/contracts";
import type { AppPermissionTool } from "@rakazo/core";
import {
  approvalRuleChoices,
  approvalRuleLabel,
  appToolLabel,
  appToolPermissionActions,
  appToolPermissionChoices,
  groupAppPermissionTools,
} from "@rakazo/core";

export function alwaysAllowActionLabel(label: string, site?: string): string {
  // The card's title names the site, and the short label keeps the buttons on one line.
  if (label === "Allow recipients for this bot") return t`Allow recipients for this bot`;
  if (site) return t`Always allow`;
  if (label === ALWAYS_ALLOW_BATCH_LABEL) return t`Always allow these tools`;
  return t`Always allow this tool`;
}

/** The approval answer that saves an Always allow for every site. */
export function allowEverySiteLabel(): string {
  return t`Allow every site`;
}

/**
 * What the rule picker lists; a bot's own rules can also cover every site it reads. The person's own
 * computer is left out there: its use is a switch in the bot's settings, and it asks by itself.
 */
export function approvalRulePickerChoices(rules: readonly ActionApprovalRule[], forBot: boolean) {
  const everySite = { matchKind: "site", matchValue: ANY_SITE_RULE_VALUE } as const;
  const offered = forBot && !rules.some((rule) => rule.matchValue === ANY_SITE_RULE_VALUE);
  return [
    ...(offered ? [{ ...everySite, label: t`Every site` }] : []),
    ...approvalRuleChoices(rules).filter(
      (choice) => !forBot || !isUserComputerToolName(choice.matchValue),
    ),
  ];
}

/** A saved rule's name in the approval settings. */
export function approvalRuleTitle(rule: ActionApprovalRule): string {
  if (rule.matchKind === "site" && rule.matchValue === ANY_SITE_RULE_VALUE) return t`Every site`;
  return approvalRuleLabel(rule);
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

export function appToolPermissions(
  permissions: Parameters<typeof appToolPermissionActions>[0],
  tools: readonly AppPermissionTool[],
  slug: string,
) {
  const { rules, save, onFailed } = appToolPermissionActions(permissions);
  const labels = {
    default: t`Default`,
    always_allow: t`Allow`,
    require_approval: t`Ask`,
    deny: t`Block`,
  };
  const { reads, other } = groupAppPermissionTools(tools);
  return {
    options: appToolPermissionChoices(permissions.data?.mode).map(({ permission, disabled }) => ({
      value: permission,
      label: labels[permission],
      disabled,
    })),
    groups: [
      { key: "reads" as const, title: t`Reads`, tools: reads },
      { key: "other" as const, title: t`Other actions`, tools: other },
    ].filter((group) => group.tools.length > 0),
    compactTools: [...other, ...reads],
    toolInfo(tool: AppPermissionTool) {
      const key = tool.approvalKey;
      return {
        key,
        label: appToolLabel(tool.name, slug),
        description: tool.description !== tool.name ? tool.description : undefined,
        value: (key && rules.get(key.toLowerCase())?.effect) || ("default" as const),
      };
    },
    save,
    onFailed,
  };
}
