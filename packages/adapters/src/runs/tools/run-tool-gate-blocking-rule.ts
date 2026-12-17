import type { resolveActionApprovalForTools } from "@rakazo/core";
import { approvalRuleLabel, decisiveActionApprovalRules } from "@rakazo/core";

function blockingRuleSuffix(resolved: ReturnType<typeof resolveActionApprovalForTools>): string {
  const labels = decisiveActionApprovalRules(resolved).map((rule) => {
    const value = rule.matchValue.trim().replace(/\s+/g, " ");
    return JSON.stringify(
      approvalRuleLabel(
        rule.matchKind === "connection_tool" ? rule : { ...rule, matchValue: value },
      ),
    );
  });
  if (labels.length === 0) return "";
  return ` by the saved ${labels.length === 1 ? "rule" : "rules"} ${labels.join(", ")}`;
}

export { blockingRuleSuffix };
