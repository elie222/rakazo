import { t } from "@lingui/core/macro";
import { formatShortHistoryDate, snoozeWakeDay } from "@rakazo/core";
import { dateLocaleForUi } from "../i18n/i18n";

const DAY_MS = 86_400_000;

// Lowercase then compose, so "é" typed as one character or as "e" plus an accent compare equal.
function searchKey(text: string): string {
  return text.toLowerCase().normalize("NFC");
}

export function filterBots<T extends { name: string; preview: string }>(
  bots: T[],
  query: string,
): T[] {
  const needle = searchKey(query.trim());
  if (!needle) return bots;
  return bots.filter((bot) => searchKey(`${bot.name} ${bot.preview}`).includes(needle));
}

export function formatThreadTime(iso: string, now = new Date(), locale = dateLocaleForUi()) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfThatDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfThatDay) / DAY_MS);

  if (dayDiff <= 0) {
    return clockTime(date, locale);
  }
  if (dayDiff === 1) {
    return t`Yesterday`;
  }
  if (dayDiff < 7) {
    return date.toLocaleDateString(locale, { weekday: "long" });
  }
  return formatShortHistoryDate(date, now, locale);
}

/** When a snoozed chat wakes: the time today, the weekday within a week, or the date. */
export function formatSnoozeWake(iso: string, now = new Date(), locale = dateLocaleForUi()) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const time = clockTime(date, locale);
  const day = snoozeWakeDay(date, now);
  return day ? `${date.toLocaleDateString(locale, day)} ${time}` : time;
}

function clockTime(date: Date, locale: string) {
  return date.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
}
