import type { ActionApprovalResolved, ActionApprovalRule } from "@rakazo/core";
import { outsideRunToolRequiresApproval, resolveActionApprovalDetail } from "@rakazo/core";

/**
 * A connector call that saves its result writes a file, so write_file's rules and its webhook
 * gate apply as well. `gated` holds the call for approval in a run started from outside.
 */
export async function savedFileGate(
  savesFile: boolean,
  trigger: string,
  loadRules: () => Promise<ActionApprovalRule[]>,
): Promise<{ rules: ActionApprovalResolved | undefined; gated: boolean }> {
  if (!savesFile) return { rules: undefined, gated: false };
  // A write_file rule that blocks or asks holds a save too; an allow there never loosens the call.
  const rules = resolveActionApprovalDetail({ toolName: "write_file", rules: await loadRules() });
  // In a webhook run only an allow rule for write_file passes the write, not one for the tool.
  const gated =
    outsideRunToolRequiresApproval(trigger, "write_file") && rules.source !== "always_allow";
  return { rules, gated };
}

/** The stricter of the call's own rules and write_file's: a block, or an ask over an allow. */
export function withSavedFileRules(
  saved: ActionApprovalResolved | undefined,
  own: ActionApprovalResolved,
): ActionApprovalResolved {
  return saved &&
    (saved.decision === "deny" || (saved.decision === "ask" && own.decision === "allow"))
    ? saved
    : own;
}
