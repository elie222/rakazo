import { formatRelativeTime as formatInLocale } from "@autobots/i18n/activity";
import { i18n } from "@lingui/core";

/** Relative time in the active UI language. */
export function formatRelativeTime(iso: string, now = new Date()): string {
  return formatInLocale(iso, i18n.locale || "en", now);
}
