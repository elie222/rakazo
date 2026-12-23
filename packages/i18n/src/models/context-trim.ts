import { i18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import type { ContextTrimPercent } from "@rakazo/contracts";
import { CONTEXT_TRIM_PERCENTS } from "@rakazo/contracts";

export function contextTrimFieldLabel(): string {
  return t`Trim context at`;
}

function contextTrimLabel(percent: ContextTrimPercent | null): string {
  if (percent === null) return t`Automatic`;
  return new Intl.NumberFormat(i18n.locale || "en", {
    style: "percent",
    maximumFractionDigits: 0,
  }).format(percent / 100);
}

export function contextTrimOptions(): { value: string; label: string }[] {
  return [null, ...CONTEXT_TRIM_PERCENTS].map((percent) => ({
    value: contextTrimValue(percent),
    label: contextTrimLabel(percent),
  }));
}

export function contextTrimValue(percent: ContextTrimPercent | null): string {
  return percent === null ? "" : String(percent);
}

export function contextTrimFromValue(value: string): ContextTrimPercent | null {
  return value === "" ? null : (Number(value) as ContextTrimPercent);
}
