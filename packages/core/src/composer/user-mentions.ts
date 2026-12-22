import type { Bot, BotAvatarSet } from "@rakazo/contracts";
import { displayName } from "../bots/display-name.js";
import { everyoneWords, groupMentionNames } from "./group-mentions.js";

/** A bot a sent message can name with `@Name`, or everyone in the group. */
export type UserMentionTarget =
  | {
      kind: "bot";
      id: string;
      name: string;
      color: string;
      avatarSet?: BotAvatarSet;
      ambiguous?: boolean;
    }
  | { kind: "everyone"; id: "everyone"; name: string };

/**
 * The targets a sent message can name: the space's bots and any additional group members. A name
 * two members share, or a bot named everyone, stays plain text: the text alone cannot say which
 * one was meant. The other words for everyone show only when the message wakes every member with
 * them.
 */
export function userMentionTargets(
  members: readonly { botId: string; name: string; color: string; avatarSet?: BotAvatarSet }[],
  text: string,
  bots: readonly Pick<Bot, "id" | "name" | "color" | "avatarSet">[] = [],
): UserMentionTarget[] {
  if (!text.includes("@")) return [];
  const names = members.map((member) => displayName(member.name, "Bot"));
  const ids = new Set(members.map((member) => member.botId));
  const candidates = [
    ...members,
    ...bots
      .filter((bot) => !ids.has(bot.id))
      .map(({ id, name, color, avatarSet }) => ({ botId: id, name, color, avatarSet })),
  ];
  const named = candidates.map((member) => ({ member, name: displayName(member.name, "Bot") }));
  const written = new Set(groupMentionNames(text, names).map((name) => name.toLowerCase()));
  const everyone =
    members.length >= 2
      ? everyoneWords(names).filter((word) => word === "everyone" || written.has(word))
      : [];
  const counts = new Map<string, number>();
  for (const { name } of named)
    counts.set(name.toLowerCase(), (counts.get(name.toLowerCase()) ?? 0) + 1);
  const targets: UserMentionTarget[] = named
    .filter(({ name }) => !everyone.includes(name.toLowerCase()))
    .map(({ member, name }) => ({
      kind: "bot",
      id: member.botId,
      ambiguous: counts.get(name.toLowerCase()) !== 1,
      name,
      color: member.color,
      avatarSet: member.avatarSet,
    }));
  targets.unshift(
    ...everyone.map((name) => ({ kind: "everyone" as const, id: "everyone" as const, name })),
  );
  return targets;
}
