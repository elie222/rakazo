import { i18n } from "@lingui/core";
import { ph, t } from "@lingui/core/macro";
import type { RoutineHistory, RoutineRun, RunActivityRow } from "@rakazo/contracts";
import { formatShortHistoryDate, routineRunLateness } from "@rakazo/core";
import { activityBrowserRouteMessage, activityPreviewText } from "./activity-preview.js";
import { runStatusMessages } from "./run-status.js";

/** "5m ago" for the last week, then a short date in `locale`. */
export function formatRelativeTime(iso: string, locale: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const seconds = Math.floor((now.getTime() - date.getTime()) / 1000);
  if (seconds < 60) return t`just now`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t`${ph({ count: minutes })}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t`${ph({ count: hours })}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return t`${ph({ count: days })}d ago`;
  return formatShortHistoryDate(date, now, locale);
}

/** "Started 2h late" for a scheduled run that started well after its time; else undefined. */
export function routineRunLateLabel(run: RoutineRun): string | undefined {
  const late = routineRunLateness(run);
  if (!late) return undefined;
  if (late.unit === "minutes") return t`Started ${ph({ count: late.count })}m late`;
  if (late.unit === "hours") return t`Started ${ph({ count: late.count })}h late`;
  return t`Started ${ph({ count: late.count })}d late`;
}

/** How replaying a routine script compares with the run that wrote it. */
export function tokenDifferenceLabel({
  writing,
  replaying,
}: {
  writing: number;
  replaying: number;
}) {
  const percent = Math.round(Math.abs(replaying / writing - 1) * 100);
  if (!percent) return t`About the same number of tokens`;
  return replaying > writing ? t`${percent}% more tokens` : t`${percent}% fewer tokens`;
}

export function routineScriptLabels(
  { replay, tokens }: NonNullable<RoutineHistory["script"]>,
  locale: string,
) {
  const at = replay && new Date(replay.at).toLocaleString(locale);
  const outcome = replay?.replied ? t`Completed` : t`No reply`;
  const rows = tokens
    ? [
        { label: t`Writing script`, value: tokens.writing },
        { label: t`Average replay`, value: tokens.replaying },
      ].map(({ label, value }) => {
        const count = value.toLocaleString(locale);
        return { label, value, text: t`${count} tokens` };
      })
    : [];
  return { last: at ? t`Last replayed ${at} (${outcome})` : undefined, rows };
}

export function runStatusLabel(status: RunActivityRow["status"]): string {
  const message = runStatusMessages[status];
  if (!message) return status;
  return i18n.locale ? i18n._(message) : message.message;
}

export function activityBrowserRouteLabel(route: RunActivityRow["browserEgressRoute"]) {
  const message = activityBrowserRouteMessage(route);
  if (!message) return undefined;
  return i18n.locale ? i18n._(message) : message.message;
}

/** What a run is about: its prompt, or who sent the agent message that started it. */
export function activityPreview(run: RunActivityRow): string {
  return activityPreviewText(
    run,
    i18n.locale ? (message, values) => i18n._({ ...message, values }) : undefined,
  );
}
