import { t } from "@lingui/core/macro";
import type { ModelThinkingControl, ThinkingLevel } from "@rakazo/contracts";

export function thinkingLevelLabel(level: ThinkingLevel): string {
  if (level === "off") return t`Off`;
  if (level === "xhigh") return t`Extra high`;
  if (level === "low") return t`Low`;
  if (level === "medium") return t`Medium`;
  if (level === "high") return t`High`;
  if (level === "minimal") return t`Minimal`;
  return t`Max`;
}

export function thinkingControlLabel(control: ModelThinkingControl): string {
  if (control === "enable-thinking") return t`Thinking switch`;
  if (control === "chat-template") return t`Chat template`;
  return t`Reasoning effort`;
}
