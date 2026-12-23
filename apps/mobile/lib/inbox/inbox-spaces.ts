import { ph, t } from "@lingui/core/macro";
import type { SpaceBot, SpaceGroup } from "@rakazo/contracts";
import {
  botAvatarActivity,
  chatSnoozed,
  groupBotsForSidebar,
  logoAvatarNeedsAttention,
  unifiedInboxGroups,
} from "@rakazo/core";
import { captureApiRequestContext, rpc, selectedSpaceId } from "../api/api";
import { adoptDeletedSpaceFallback, selectSpace } from "../api/api-server";
import type { MobileBot, MobileGroup, MobileSpace } from "../api/mobile-types";
import { mobileLogoAvatarActivity } from "../bots/logo-avatar-activity";
import type { InboxSignal } from "./offscreen-unreads";

export type InboxSpace = Pick<
  MobileSpace,
  | "id"
  | "name"
  | "isDefault"
  | "paused"
  | "inboxOrganization"
  | "hasContent"
  | "canDelete"
  | "botCount"
  | "botSections"
  | "hasGuests"
> & {
  bots: (MobileBot | SpaceBot)[];
  groups: (MobileGroup | SpaceGroup)[];
};

export type InboxSpaceItem =
  | {
      type: "bot";
      bot: MobileBot | SpaceBot;
      origin?: string;
    }
  | { type: "group"; group: MobileGroup | SpaceGroup; origin?: string }
  | {
      type: "heading";
      key: string;
      title: string;
      space?: InboxSpace;
      sectionId?: string;
      collapsed?: boolean;
      count?: number;
      /** The Spaces listed next to this one. The merged list is sorted by activity and has none. */
      spaceAboveId?: string;
      spaceBelowId?: string;
    };

export type PinnedChat =
  | { kind: "bot"; bot: MobileBot | SpaceBot; origin?: string }
  | { kind: "group"; group: MobileGroup | SpaceGroup; origin?: string };
export type InboxItem = InboxSpaceItem | { type: "pinned"; chats: PinnedChat[] };

/** A bot waiting on you: a question or an approval only you can answer. */
export function botNeedsAttention(
  bot: MobileBot | SpaceBot,
  activity = mobileLogoAvatarActivity.getActivity(bot.id, bot.status),
): boolean {
  // Every row asks, so read the avatar only for a bot that is waiting.
  return logoAvatarNeedsAttention(activity) && botAvatarActivity(bot, activity) === activity;
}

/** What a chat adds to the off-screen unread pills: unread, and a bot waiting on you. */
function chatSignal(chat: PinnedChat): InboxSignal {
  // A snoozed chat asks for nothing until it wakes, even shown under its open Snoozed heading.
  if (chatSnoozed(chat.kind === "bot" ? chat.bot : chat.group, Date.now())) {
    return { unread: 0, attention: 0 };
  }
  return chat.kind === "bot"
    ? {
        unread: chat.bot.unread ? 1 : 0,
        attention: botNeedsAttention(chat.bot) ? 1 : 0,
      }
    : { unread: chat.group.unread ? 1 : 0, attention: 0 };
}

export function inboxItemKey(item: InboxItem): string {
  if (item.type === "pinned") return "pinned";
  if (item.type === "heading") return `heading-${item.key}`;
  if (item.type === "bot") return item.bot.id;
  return `group-${item.group.id}`;
}

export function inboxSignal(item: InboxItem): InboxSignal {
  if (item.type === "heading") return { unread: 0, attention: 0 };
  if (item.type === "bot") return chatSignal({ kind: "bot", bot: item.bot });
  if (item.type === "group") return chatSignal({ kind: "group", group: item.group });
  return item.chats.map(chatSignal).reduce(
    (total, signal) => ({
      unread: total.unread + signal.unread,
      attention: total.attention + signal.attention,
    }),
    { unread: 0, attention: 0 },
  );
}

export function canDeleteInboxSpace(space: Pick<InboxSpace, "isDefault" | "canDelete">) {
  return !space.isDefault && space.canDelete === true;
}

/** Names every bot that goes with the space, archived and other members' included. */
export function deleteSpaceTitle(space: Pick<InboxSpace, "name" | "botCount" | "bots">) {
  // Servers before botCount only listed the member's active bots.
  const bots = space.botCount ?? space.bots.length;
  if (bots === 0) return t`Delete ${ph({ name: space.name })}?`;
  if (bots === 1) return t`Delete ${ph({ name: space.name })} and its bot?`;
  return t`Delete ${ph({ name: space.name })} and its ${ph({ count: bots })} bots?`;
}

/** Only headings with no chats under them, counting chats in collapsed sections. */
export function inboxHasNoChats(items: readonly { type: string; count?: number }[]): boolean {
  return items.every((item) => item.type === "heading" && !item.count);
}

/** A brand-new space renders only its heading until it has a bot or group. */
export function inboxNeedsCreateHint(items: readonly { type: string; count?: number }[]): boolean {
  return items.length > 0 && inboxHasNoChats(items);
}

/** The heading of a space's snoozed chats, which starts folded. */
export function snoozedHeadingKey(spaceId: string) {
  return `${spaceId}:snoozed`;
}

/** Folds a whole Space, matching the `space:<id>` keys of the web sidebar. */
export function spaceHeadingKey(spaceId: string) {
  return `space:${spaceId}`;
}

/** Pins stay above the list unless snoozed. Keep the Space identity even for current chats. */
export function buildInboxListData(
  { spaces, labels }: { spaces: InboxSpace[]; labels: ReadonlyMap<string, string> },
  collapsed: ReadonlySet<string>,
  editableSpaceId: string | undefined,
  now: number,
  sharing: boolean,
): InboxItem[] {
  if (sharing) {
    return spaceInboxItems(
      spaces.filter((space) => space.bots.length > 0).map((space) => ({ ...space, groups: [] })),
      collapsed,
      undefined,
      now,
    );
  }
  const pinned: PinnedChat[] = [];
  const listed = spaces.map((space) => {
    if (labels.size && !space.hasGuests) return space;
    const origin = labels.get(space.id);
    const bots = space.bots.filter((bot) => {
      if (!bot.pinned || chatSnoozed(bot, now)) return true;
      pinned.push({ kind: "bot", bot, origin });
      return false;
    });
    const groups = space.groups.filter((group) => {
      if (!group.pinned || chatSnoozed(group, now)) return true;
      pinned.push({ kind: "group", group, origin });
      return false;
    });
    return { ...space, bots, groups };
  });
  if (labels.size) {
    const {
      pinned: tiles,
      recent,
      separate,
    } = unifiedInboxGroups(
      listed,
      (space) => ({
        hasGuests: space.hasGuests,
        keepEmpty: !space.hasContent,
        rows: spaceRows(space, labels.get(space.id)),
      }),
      (row) => {
        const chat = rowChat(row);
        return { pinned: chat.pinned && !chatSnoozed(chat, now), updatedAt: chat.updatedAt };
      },
    );
    const { chats, tail } = splitRows(recent, now, "inbox:snoozed", collapsed);
    const items: InboxItem[] = [
      ...chats,
      ...tail,
      ...spaceInboxItems(separate, collapsed, editableSpaceId, now, labels),
    ];
    for (const row of tiles) {
      pinned.push(
        row.type === "bot"
          ? { kind: "bot", bot: row.bot, origin: row.origin }
          : { kind: "group", group: row.group, origin: row.origin },
      );
    }
    return pinned.length ? [{ type: "pinned", chats: pinned }, ...items] : items;
  }
  const items = spaceInboxItems(listed, collapsed, editableSpaceId, now);
  return pinned.length ? [{ type: "pinned", chats: pinned }, ...items] : items;
}

type InboxChat = Extract<InboxSpaceItem, { type: "bot" | "group" }>;

function rowChat(item: InboxChat) {
  return item.type === "bot" ? item.bot : item.group;
}

function spaceRows(space: Pick<InboxSpace, "bots" | "groups">, origin?: string): InboxChat[] {
  return [
    ...space.bots.map((bot) => ({ type: "bot" as const, bot, origin })),
    ...space.groups.map((group) => ({ type: "group" as const, group, origin })),
  ];
}

/** A compact, read-only list for an account before switching to it. */
export function parkedInboxChats(space: Pick<InboxSpace, "bots" | "groups">, now: number) {
  return spaceRows(space)
    .filter((row) => !chatSnoozed(rowChat(row), now))
    .sort((a, b) => {
      const left = rowChat(a);
      const right = rowChat(b);
      return (
        Number(right.pinned) - Number(left.pinned) ||
        Date.parse(right.updatedAt) - Date.parse(left.updatedAt)
      );
    });
}

function splitRows(rows: InboxChat[], now: number, key: string, collapsed: ReadonlySet<string>) {
  const chats: InboxChat[] = [];
  const snoozed: InboxChat[] = [];
  for (const row of rows) {
    (chatSnoozed(rowChat(row), now) ? snoozed : chats).push(row);
  }
  const tail: InboxSpaceItem[] = [];
  if (snoozed.length) {
    const folded = !collapsed.has(key);
    tail.push({
      type: "heading",
      key,
      title: t`Snoozed`,
      collapsed: folded,
      count: snoozed.length,
    });
    if (!folded) tail.push(...snoozed);
  }
  return { chats, tail };
}

/**
 * `collapsed` holds Space and section heading keys; for the snoozed heading, which starts folded,
 * it holds it open. Snoozed chats leave their sections for that heading, at the end of their space.
 */
export function spaceInboxItems(
  spaces: InboxSpace[],
  collapsed: ReadonlySet<string> = new Set(),
  editableSpaceId?: string,
  now = Date.now(),
  labels?: ReadonlyMap<string, string>,
): InboxSpaceItem[] {
  return spaces.flatMap((space, index): InboxSpaceItem[] => {
    const origin = labels?.get(space.id);
    const neighbours = labels?.size
      ? {}
      : { spaceAboveId: spaces[index - 1]?.id, spaceBelowId: spaces[index + 1]?.id };
    const allChats = spaceRows(space, origin);
    const { chats, tail } = splitRows(allChats, now, snoozedHeadingKey(space.id), collapsed);
    const items: InboxSpaceItem[] = [];
    // A Space with guests keeps its heading, which marks them, even as the only one.
    if (
      labels?.size ||
      spaces.length > 1 ||
      !space.isDefault ||
      allChats.length === 0 ||
      space.hasGuests
    ) {
      // Only Spaces with rows beneath their heading (chats or saved sections) can fold; an empty
      // Space or one whose chats are all pinned tiles above the list has nothing here to hide.
      if (allChats.length > 0 || space.botSections.length > 0) {
        const folded = collapsed.has(spaceHeadingKey(space.id));
        items.push({
          type: "heading",
          key: space.id,
          title: origin ?? space.name,
          space,
          collapsed: folded,
          count: allChats.length,
          ...neighbours,
        });
        // A folded Space hides its chats and its section headings.
        if (folded) return items;
      } else {
        items.push({
          type: "heading",
          key: space.id,
          title: origin ?? space.name,
          space,
          ...neighbours,
        });
      }
    }
    const sectionRows = chats.map((row) => {
      const { id, pinned, sectionId } = rowChat(row);
      return { id, pinned, sectionId, row };
    });
    for (const group of groupBotsForSidebar(sectionRows, space.botSections, {
      includeEmptySections: true,
      labels: { pinned: t`Pinned`, unassigned: t`Unassigned` },
    })) {
      if (group.title) {
        const key = `${space.id}:${group.key}`;
        items.push({
          type: "heading",
          key,
          title: group.title,
          ...(space.id === editableSpaceId && group.key.startsWith("section:")
            ? { sectionId: group.key.slice("section:".length) }
            : {}),
          collapsed: collapsed.has(key),
          count: group.bots.length,
        });
        if (collapsed.has(key)) continue;
      }
      for (const item of group.bots) items.push(item.row);
    }
    return [...items, ...tail];
  });
}

export async function selectInboxSpace(
  spaceId: string,
  refresh: () => Promise<void>,
  select: (spaceId: string) => Promise<boolean>,
) {
  if (!(await select(spaceId).catch(() => false))) return false;
  await refresh();
  return true;
}

export async function retryInboxSpaceFallback(spaceId: string, refresh: () => Promise<void>) {
  if (!(await adoptDeletedSpaceFallback(spaceId))) return false;
  await refresh();
  return true;
}

// Return the selection to retry if native storage fails after a successful deletion.
// The inbox must not refresh against the deleted selection in that case.
export async function removeInboxSpace(
  spaceId: string,
  refresh: () => Promise<void>,
): Promise<string | null> {
  const response = await rpc(
    "spaces/remove",
    { spaceId },
    { requestContext: await captureApiRequestContext(spaceId) },
  );
  if (selectedSpaceId() === spaceId) {
    if (await selectSpace(response.activeSpaceId).catch(() => false)) {
      await refresh();
      return null;
    }
    const durable = await adoptDeletedSpaceFallback(response.activeSpaceId);
    await refresh();
    return durable ? null : response.activeSpaceId;
  }
  await refresh();
  return null;
}
