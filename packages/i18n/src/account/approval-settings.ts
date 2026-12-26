import { t } from "@lingui/core/macro";
import type { ActionApprovalRule } from "@rakazo/contracts";
import { ANY_SITE_RULE_VALUE } from "@rakazo/contracts";
import type { AppPermissionTool } from "@rakazo/core";
import {
  approvalRuleChoices,
  approvalRuleLabel,
  appToolLabel,
  appToolPermissionActions,
  appToolPermissionChoices,
  groupAppPermissionTools,
} from "@rakazo/core";

/** A bot's own rules can also cover every site it opens. */
export function approvalRulePickerChoices(rules: readonly ActionApprovalRule[], forBot: boolean) {
  const everySite = { matchKind: "site", matchValue: ANY_SITE_RULE_VALUE } as const;
  const offered = forBot && !rules.some((rule) => rule.matchValue === ANY_SITE_RULE_VALUE);
  return [
    ...(offered ? [{ ...everySite, label: t`Every site` }] : []),
    ...approvalRuleChoices(rules),
  ];
}

/** A saved rule's name in the approval settings. */
export function approvalRuleTitle(rule: ActionApprovalRule): string {
  if (rule.matchKind === "site" && rule.matchValue === ANY_SITE_RULE_VALUE) return t`Every site`;
  return approvalRuleLabel(rule);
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
    options: appToolPermissionChoices(permissions.data?.mode, permissions.data?.awayMode).map(
      ({ permission, disabled }) => ({
        value: permission,
        label: labels[permission],
        disabled,
      }),
    ),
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
