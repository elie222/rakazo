import type { DesktopNotchState, RunActivityRow } from "@rakazo/contracts";
import { activitySections, chatKey } from "./activity-sections.js";
import { isRunWaitingOnUser } from "./run-state.js";

/**
 * The Notch lists the chats the Activity page calls Working or Needs attention: one row per chat,
 * snoozed chats left out. `waitingLine` and `lineOf` supply the page's own wording.
 */
export function notchState({
  active,
  bots,
  groups,
  now,
  waitingLine,
  lineOf,
}: {
  active: readonly RunActivityRow[];
  bots: readonly { id: string; unread: boolean; snoozedUntil?: string | null }[];
  groups: readonly { id: string; unread: boolean; snoozedUntil?: string | null }[];
  now: number;
  waitingLine: string;
  lineOf: (run: RunActivityRow) => string;
}): DesktopNotchState {
  const { attention, working } = activitySections({ active, recent: [], bots, groups, now });
  const rows = [...attention, ...working].map((run) => {
    const waiting = isRunWaitingOnUser(run.status);
    return {
      chatKey: chatKey(run),
      title: run.groupName ?? run.botName,
      line: waiting ? waitingLine : lineOf(run),
      status: waiting ? ("waiting" as const) : ("working" as const),
    };
  });
  const waiting = rows.filter((row) => row.status === "waiting");
  return {
    count: rows.length,
    waiting: waiting.length,
    rows: [...waiting, ...rows.filter((row) => row.status === "working")],
  };
}
