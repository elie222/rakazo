import { ph, t } from "@lingui/core/macro";
import type { SpaceBot, SpaceGroup } from "@rakazo/contracts";
import {
  botAvatarActivity,
  chatSnoozed,
  groupBotsForSidebar,
  logoAvatarNeedsAttention,
  recentChatFirst,
} from "@rakazo/core";
import { rpc, selectedSpaceId } from "../api/api";
import { adoptDeletedSpaceFallback, selectSpace } from "../api/api-server";
import type { MobileBot, MobileGroup, MobileSpace } from "../api/mobile-types";
import { mobileLogoAvatarActivity } from "../bots/logo-avatar-activity";
import type { InboxSignal } from "./offscreen-unreads";

export type InboxSpace = Pick<
  MobileSpace,
  | "id"
  | "name"
  | "isDefault"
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
    };

export type PinnedChat =
  | { kind: "bot"; bot: MobileBot | SpaceBot; origin?: string }
  | { kind: "group"; group: MobileGroup | SpaceGroup; origin?: string };
export type InboxItem = InboxSpaceItem | { type: "pinned"; chats: PinnedChat[] };

/** A bot waiting on you: a question or an approval only you can answer. */
export function botNeedsAttention(bot: MobileBot | SpaceBot): boolean {
  const activity = mobileLogoAvatarActivity.getActivity(bot.id, bot.status);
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
  if (labels?.size) {
    // Keep the guest warning on its own Space heading.
    const recent = spaces
      .filter((space) => !space.hasGuests)
      .flatMap((space) => {
        const origin = labels.get(space.id);
        return [
          ...space.bots.map((bot) => ({ type: "bot" as const, bot, origin })),
          ...space.groups.map((group) => ({ type: "group" as const, group, origin })),
        ];
      });
    const chat = (item: (typeof recent)[number]) => (item.type === "bot" ? item.bot : item.group);
    const items: InboxSpaceItem[] = recent
      .filter((item) => !chatSnoozed(chat(item), now))
      .sort((a, b) => recentChatFirst(chat(a), chat(b)));
    const snoozed = recent.filter((item) => chatSnoozed(chat(item), now));
    if (snoozed.length) {
      const key = "inbox:snoozed";
      const folded = !collapsed.has(key);
      items.push({
        type: "heading",
        key,
        title: t`Snoozed`,
        collapsed: folded,
        count: snoozed.length,
      });
      if (!folded) items.push(...snoozed);
    }
    const guests = spaces.filter((space) => space.hasGuests);
    return [...items, ...spaceInboxItems(guests, collapsed, editableSpaceId, now)];
  }
  return spaces.flatMap((space): InboxSpaceItem[] => {
    const allChats = [
      ...space.bots.map((chat) => ({
        type: "bot" as const,
        bot: chat,
        id: chat.id,
        pinned: chat.pinned,
        sectionId: chat.sectionId,
      })),
      ...space.groups.map((chat) => ({
        type: "group" as const,
        group: chat,
        id: chat.id,
        pinned: chat.pinned,
        sectionId: chat.sectionId,
      })),
    ];
    const isSnoozed = (item: (typeof allChats)[number]) =>
      chatSnoozed(item.type === "bot" ? item.bot : item.group, now);
    const snoozed = allChats.filter(isSnoozed);
    const chats = allChats.filter((item) => !isSnoozed(item));
    const items: InboxSpaceItem[] = [];
    // A Space with guests keeps its heading, which marks them, even as the only one.
    if (spaces.length > 1 || !space.isDefault || allChats.length === 0 || space.hasGuests) {
      // Only Spaces with rows beneath their heading (chats or saved sections) can fold; an empty
      // Space or one whose chats are all pinned tiles above the list has nothing here to hide.
      if (allChats.length > 0 || space.botSections.length > 0) {
        const folded = collapsed.has(spaceHeadingKey(space.id));
        items.push({
          type: "heading",
          key: space.id,
          title: space.name,
          space,
          collapsed: folded,
          count: allChats.length,
        });
        // A folded Space hides its chats and its section headings.
        if (folded) return items;
      } else {
        items.push({ type: "heading", key: space.id, title: space.name, space });
      }
    }
    for (const group of groupBotsForSidebar(chats, space.botSections, {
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
      for (const item of group.bots) {
        if (item.type === "bot") {
          items.push({ type: "bot", bot: item.bot });
        } else {
          items.push({ type: "group", group: item.group });
        }
      }
    }
    if (snoozed.length > 0) {
      const key = snoozedHeadingKey(space.id);
      const folded = !collapsed.has(key);
      items.push({
        type: "heading",
        key,
        title: t`Snoozed`,
        collapsed: folded,
        count: snoozed.length,
      });
      if (!folded) {
        for (const item of snoozed) {
          items.push(
            item.type === "bot"
              ? { type: "bot", bot: item.bot }
              : { type: "group", group: item.group },
          );
        }
      }
    }
    return items;
  });
}

export async function selectInboxSpace(spaceId: string, refresh: () => Promise<void>) {
  if (!(await selectSpace(spaceId).catch(() => false))) return false;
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
  const response = await rpc("spaces/remove", { spaceId });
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
