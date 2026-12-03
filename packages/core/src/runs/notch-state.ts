import type { DesktopNotchState, RunActivityRow } from "@rakazo/contracts";
import { chatSnoozed } from "../threads/chat-snooze.js";
import { activitySections, chatKey } from "./activity-sections.js";
import { isRunWaitingOnUser, isRunWorking } from "./run-state.js";

/** The Notch shows this many rows; `more` counts the rest. */
export const NOTCH_MAX_ROWS = 6;

type SpaceChat = { id: string; unread: boolean; snoozedUntil?: string | null };

/**
 * The Notch lists the chats the Activity page calls Working or Needs attention, across every Space:
 * one row per chat, snoozed chats left out, Needs you first and then the newest work.
 * The open Space comes from `active` (runs.list, which already leaves out background work, and a
 * group is one row, "<bot>: <prompt>"). Other Spaces come from their bots' status, which cannot
 * tell background work apart and has no group status; their rows carry `spaceName` and, while
 * working, the Space name as the line. `waitingLine` and `lineOf` supply the page's own wording.
 */
export function notchState({
  active,
  bots,
  groups,
  spaceId,
  spaces = [],
  now,
  waitingLine,
  lineOf,
}: {
  active: readonly RunActivityRow[];
  bots: readonly SpaceChat[];
  groups: readonly SpaceChat[];
  spaceId?: string;
  spaces?: readonly {
    id: string;
    name: string;
    bots: readonly (SpaceChat & {
      name: string;
      status: string;
      updatedAt?: string;
    })[];
  }[];
  now: number;
  waitingLine: string;
  lineOf: (run: RunActivityRow) => string;
}): DesktopNotchState {
  const { attention, working } = activitySections({ active, recent: [], bots, groups, now });
  const open = [...attention, ...working].map((run) => {
    const waiting = isRunWaitingOnUser(run.status);
    return {
      at: run.updatedAt,
      chatKey: chatKey(run),
      title: run.groupName ?? run.botName,
      line: waiting ? waitingLine : run.groupName ? `${run.botName}: ${lineOf(run)}` : lineOf(run),
      status: waiting ? ("waiting" as const) : ("working" as const),
    };
  });
  const other = spaces
    .filter((space) => space.id !== spaceId)
    .flatMap((space) =>
      space.bots
        .filter(
          (bot) =>
            (isRunWorking(bot.status) || isRunWaitingOnUser(bot.status)) && !chatSnoozed(bot, now),
        )
        .map((bot) => {
          const waiting = isRunWaitingOnUser(bot.status);
          return {
            at: bot.updatedAt ?? "",
            chatKey: `bot:${bot.id}`,
            title: bot.name,
            line: waiting ? waitingLine : space.name,
            status: waiting ? ("waiting" as const) : ("working" as const),
            spaceName: space.name,
          };
        }),
    );
  const all = [...open, ...other].sort(
    (a, b) =>
      Number(b.status === "waiting") - Number(a.status === "waiting") || b.at.localeCompare(a.at),
  );
  const shown = all.slice(0, NOTCH_MAX_ROWS).map(({ at: _at, ...row }) => row);
  return {
    count: all.length,
    waiting: all.filter((row) => row.status === "waiting").length,
    more: all.length - shown.length,
    rows: shown,
  };
}
