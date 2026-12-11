import type { Bot, Group, Space, SpaceBot, SpaceGroup } from "@rakazo/contracts";
import type { IsoDay } from "@rakazo/core";
import { isoDay } from "@rakazo/core";

type Archivable = { archivedAt?: string | null };

/** A chat as Recents lists it: a bot's chat or a group chat from any space's roster. */
export type RecentsChat =
  | { kind: "bot"; chat: SpaceBot & Archivable }
  | { kind: "group"; chat: SpaceGroup & Archivable };

/**
 * The open space's live roster, plus the chats of the other spaces as the space list holds them.
 * A chat the live roster has wins over its copy in the space list.
 */
export function recentsRoster(
  spaces: readonly Space[],
  openSpaceId: string | undefined,
  bots: readonly Bot[],
  groups: readonly Group[],
) {
  const others = spaces.filter((space) => space.id !== openSpaceId);
  const unseen = <T extends { id: string }>(live: readonly T[], listed: readonly T[]) => {
    const ids = new Set(live.map((chat) => chat.id));
    return listed.filter((chat) => !ids.has(chat.id));
  };
  return {
    bots: [
      ...bots,
      ...unseen(
        bots,
        others.flatMap((space) => space.bots),
      ),
    ],
    groups: [
      ...groups,
      ...unseen(
        groups,
        others.flatMap((space) => space.groups),
      ),
    ],
  };
}

/** One chat's use on one local day. */
export type ChatDay = {
  day: IsoDay;
  kind: RecentsChat["kind"];
  id: string;
  /** The last time it was used that day. */
  lastAt: string;
};

export function chatKey(kind: RecentsChat["kind"], id: string) {
  return `${kind}:${id}`;
}

/** Every chat that isn't archived, most recent first. */
export function recentsChats(
  bots: readonly (SpaceBot & Archivable)[],
  groups: readonly (SpaceGroup & Archivable)[],
): RecentsChat[] {
  const chats: RecentsChat[] = [
    ...bots.filter((bot) => !bot.archivedAt).map((chat) => ({ kind: "bot" as const, chat })),
    ...groups
      .filter((group) => !group.archivedAt)
      .map((chat) => ({ kind: "group" as const, chat })),
  ];
  return chats.sort((a, b) => b.chat.updatedAt.localeCompare(a.chat.updatedAt));
}

/**
 * Each chat's latest day only, from the roster the sidebar already holds. A stand-in until the
 * server reports every day a chat was used.
 */
export function rosterActivity(chats: readonly RecentsChat[]): ChatDay[] {
  return chats.map(({ kind, chat }) => ({
    day: isoDay(new Date(chat.updatedAt)),
    kind,
    id: chat.id,
    lastAt: chat.updatedAt,
  }));
}

/** How many chats were used on each day. */
export function chatsPerDay(activity: readonly ChatDay[]): Map<IsoDay, number> {
  const counts = new Map<IsoDay, number>();
  for (const entry of activity) counts.set(entry.day, (counts.get(entry.day) ?? 0) + 1);
  return counts;
}

/** The chats used on `day`, latest first. */
export function chatsOn(activity: readonly ChatDay[], day: IsoDay): ChatDay[] {
  return activity
    .filter((entry) => entry.day === day)
    .sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}
