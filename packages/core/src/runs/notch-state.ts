import type { DesktopNotchAvatar, DesktopNotchState, RunActivityRow } from "@rakazo/contracts";
import { truncatePlainText } from "../messages/markdown-plain.js";
import { chatSnoozed } from "../threads/chat-snooze.js";
import { activitySections, chatKey } from "./activity-sections.js";
import { isRunWaitingOnUser, isRunWorking } from "./run-state.js";

/** The Notch shows this many rows; `more` counts the rest. */
export const NOTCH_MAX_ROWS = 8;
/** A prompt is cut to this, well inside what the desktop app accepts (200). */
const NOTCH_MAX_PROMPT = 160;

type SpaceChat = { id: string; unread: boolean; snoozedUntil?: string | null };
type NotchRow = DesktopNotchState["rows"][number];

/**
 * The Notch lists the chats the Activity page calls Working or Needs attention, across every Space:
 * one row per chat, snoozed chats left out, Needs you first and then the newest work.
 * The open Space comes from `active` (runs.list, which already leaves out background work, and a
 * group is one row, "<bot>: <prompt>"). Other Spaces come from their bots' direct chat status, which cannot
 * tell background work apart, has no group status and no run time; their rows carry `spaceName`
 * and, while working, the Space name as the line, and keep the sidebar's order after the open
 * Space's. `waitingLine` and `lineOf` supply the page's own wording, `avatarOf` each bot's avatar
 * and Pose. `previous`, every chat that needed the user before (`waiting` of the last result, not
 * only the rows shown), tells which one only now began to: that one is the `alert`, when it is
 * shown. Without it nothing is new.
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
  avatarOf,
  previous,
}: {
  active: readonly RunActivityRow[];
  bots: readonly SpaceChat[];
  groups: readonly (SpaceChat & { members?: readonly { botId: string }[] })[];
  /** The open Space: its rows carry this id, the others' their own. */
  spaceId: string;
  spaces?: readonly {
    id: string;
    name: string;
    bots: readonly (SpaceChat & {
      name: string;
      status: string;
      threadStatus?: string;
    })[];
  }[];
  now: number;
  waitingLine: string;
  lineOf: (run: RunActivityRow) => string;
  avatarOf: (botId: string) => DesktopNotchAvatar;
  previous?: ReadonlySet<string> | null;
}): { state: DesktopNotchState; waiting: Set<string> } {
  const { attention, working } = activitySections({ active, recent: [], bots, groups, now });
  const members = new Map(groups.map((group) => [group.id, group.members ?? []]));
  const open = [...attention, ...working].map((run) => {
    const waiting = isRunWaitingOnUser(run.status);
    const prompt = truncatePlainText(
      run.groupName ? `${run.botName}: ${lineOf(run)}` : lineOf(run),
      NOTCH_MAX_PROMPT,
    );
    const group = (run.groupId ? members.get(run.groupId) : undefined)?.slice(0, 3);
    return {
      at: run.updatedAt,
      chatKey: chatKey(run),
      spaceId,
      title: run.groupName ?? run.botName,
      line: waiting ? waitingLine : prompt,
      status: waiting ? ("waiting" as const) : ("working" as const),
      lead: run.botId,
      group: group && group.length > 1 ? group.map((member) => member.botId) : undefined,
      prompt,
      since: run.updatedAt,
    };
  });
  // A bot's own `status` counts its group work too; the row opens its direct chat, so that
  // chat's status alone counts.
  const other = spaces
    .filter((space) => space.id !== spaceId)
    .flatMap((space) =>
      space.bots
        .map((bot) => ({ ...bot, status: bot.threadStatus ?? "idle" }))
        .filter(
          (bot) =>
            (isRunWorking(bot.status) || isRunWaitingOnUser(bot.status)) && !chatSnoozed(bot, now),
        )
        .map((bot) => {
          const waiting = isRunWaitingOnUser(bot.status);
          return {
            at: "",
            chatKey: `bot:${bot.id}`,
            spaceId: space.id,
            title: bot.name,
            line: waiting ? waitingLine : space.name,
            status: waiting ? ("waiting" as const) : ("working" as const),
            spaceName: space.name,
            lead: bot.id,
            group: undefined,
          };
        }),
    );
  // A stable sort: the other Spaces' rows, which have no time, stay in the sidebar's order.
  const all = [...open, ...other].sort(
    (a, b) =>
      Number(b.status === "waiting") - Number(a.status === "waiting") || b.at.localeCompare(a.at),
  );
  // Avatars only for the rows shown: a photo is shrunk for each one asked for.
  const shown: NotchRow[] = all
    .slice(0, NOTCH_MAX_ROWS)
    .map(({ at: _at, lead, group, ...row }) => ({
      ...row,
      avatar: avatarOf(lead),
      ...(group && { members: group.map(avatarOf) }),
    }));
  const waiting = new Set(all.filter((row) => row.status === "waiting").map((row) => row.chatKey));
  const fresh = shown.find((row) => row.status === "waiting" && !previous?.has(row.chatKey));
  return {
    state: {
      count: all.length,
      waiting: waiting.size,
      more: all.length - shown.length,
      rows: shown,
      ...(previous && fresh && { alert: fresh.chatKey }),
    },
    waiting,
  };
}
