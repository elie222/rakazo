import type { CronFreq } from "@autobots/core";
import { t } from "@lingui/core/macro";

/** `CRON_FREQ_LABELS` from core, translated. */
export function cronFreqLabel(freq: CronFreq): string {
  switch (freq) {
    case "Every hour":
      return t`Every hour`;
    case "Every day":
      return t`Every day`;
    case "Weekdays":
      return t`Weekdays`;
    case "Every week":
      return t`Every Monday`;
    case "Every month":
      return t`Monthly on the 1st`;
    case "Interval":
      return t`Interval`;
    case "Advanced":
      return t`Advanced`;
    default:
      return freq;
  }
}
