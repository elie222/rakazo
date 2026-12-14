import { selectedAskActionLabel } from "@autobots/core";
import { alwaysAllowActionLabel } from "@autobots/i18n/approval-action";
import { ph, t } from "@lingui/core/macro";

export type AskAction = { id: string; label: string; outcome?: "created" | "cancelled" };

/**
 * The server's labels on the user's-computer approval, whose "allow" covers the whole space. Cards
 * from before it covered the space carry the older label.
 */
const ALLOW_IN_SPACE = new Set(["Allow in this space", "Allow for this chat"]);

export function allowsSpace(actions: AskAction[] | undefined): boolean {
  return actions?.some((action) => ALLOW_IN_SPACE.has(action.label)) ?? false;
}

export function askActionLabel(
  action: AskAction,
  { approval, site }: { approval: boolean; site?: string },
): string {
  if (!approval) return action.label;
  if (action.outcome === "created") return t`Create space`;
  if (action.outcome === "cancelled") return t`Cancel`;
  if (action.id === "allow" && ALLOW_IN_SPACE.has(action.label)) return t`Allow in this space`;
  // The server's label when approving makes the change itself, as replacing another bot's instructions.
  if (action.id === "allow" && action.label === "Apply now") return t`Apply now`;
  if (action.id === "allow") return t`Allow once`;
  if (action.id === "always") return alwaysAllowActionLabel(action.label, site);
  if (action.id === "deny") return t`Deny`;
  return action.label;
}

export function formatApprovalAnswer(
  answer: string | undefined,
  actions: AskAction[] | undefined,
  approval: boolean,
): string {
  if (!answer) return t`Answered`;
  const selectedAction = actions?.find((action) => action.id === answer);
  const outcome = selectedAction?.outcome;
  if (approval && outcome === "created") return t`Created`;
  if (approval && outcome === "cancelled") return t`Cancelled`;
  if (approval && answer === "allow")
    return allowsSpace(actions) ? t`Allowed in this space` : t`Allowed once`;
  if (approval && answer === "always") return t`Always allowed`;
  if (approval && answer === "deny") return t`Denied`;
  return t`Answered: ${ph({ answer: selectedAskActionLabel(answer, actions) })}`;
}
