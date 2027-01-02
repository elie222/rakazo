import { i18n } from "@lingui/core";
import { ph, t } from "@lingui/core/macro";
import type { RoutineHistory, RoutineRun, RunActivityRow } from "@rakazo/contracts";
import { formatRoutineRunAt, formatShortHistoryDate, routineRunLateness } from "@rakazo/core";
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

/** When a saved routine script last replayed and what that costs next to writing it. */
export function routineScriptRows(
  { replayedAt, tokens }: NonNullable<RoutineHistory["script"]>,
  locale: string,
) {
  const count = (value: number) => t`${ph({ tokens: value.toLocaleString(locale) })} tokens`;
  return [
    ...(replayedAt
      ? [
          {
            label: t`Last replayed`,
            value: formatRoutineRunAt({ createdAt: replayedAt, startedAt: null }, locale),
          },
        ]
      : []),
    ...(tokens
      ? [
          { label: t`Writing script`, value: count(tokens.writing) },
          { label: t`Average replay`, value: count(tokens.replaying) },
        ]
      : []),
  ];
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
