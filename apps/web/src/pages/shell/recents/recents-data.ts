import type { Bot, Group } from "@rakazo/contracts";
import type { IsoDay } from "@rakazo/core";
import { isoDay } from "@rakazo/core";

/** A chat as Recents lists it: a bot's chat or a group chat from the roster. */
export type RecentsChat = { kind: "bot"; chat: Bot } | { kind: "group"; chat: Group };

/** One chat's activity on one local day: the messages the person sent there that day. */
export type ChatDay = {
  day: IsoDay;
  kind: RecentsChat["kind"];
  id: string;
  messages: number;
  /** The last of those messages. */
  lastAt: string;
};

export function chatKey(kind: RecentsChat["kind"], id: string) {
  return `${kind}:${id}`;
}

/** Every chat that isn't archived, most recent first. */
export function recentsChats(bots: readonly Bot[], groups: readonly Group[]): RecentsChat[] {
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
    messages: 1,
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
