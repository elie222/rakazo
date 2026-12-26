import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { SnoozePreset } from "@rakazo/core";

export type InboxChatKind = "bot" | "group";
export type InboxRowAction = "read" | "unread" | "archive" | "pin" | "unpin" | "delete";

export const INBOX_ROW_ACTIONS = {
  read: { label: msg`Mark as Read`, systemImage: "checkmark.message.fill" },
  unread: { label: msg`Mark as Unread`, systemImage: "message.badge.filled.fill" },
  archive: { label: msg`Archive`, systemImage: "eye.slash" },
  pin: { label: msg`Pin`, systemImage: "pin" },
  unpin: { label: msg`Unpin`, systemImage: "pin.slash" },
  delete: { label: msg`Delete`, systemImage: "trash" },
} as const satisfies Record<InboxRowAction, { label: MessageDescriptor; systemImage: string }>;

/** The snooze choices in a chat's menu; translated where shown. */
export const SNOOZE_LABELS = {
  hour: msg`1 hour`,
  threeHours: msg`3 hours`,
  tomorrow: msg`Tomorrow`,
  nextWeek: msg`Next week`,
} as const satisfies Record<SnoozePreset, MessageDescriptor>;

export type InboxSwipeActions = {
  leading?: InboxRowAction;
  trailing: readonly InboxRowAction[];
};

/** Swipe right toggles read state; swipe left offers Archive outermost, then Pin, and a full swipe archives. */
export function inboxRowActions(chat: { unread?: boolean; pinned?: boolean }): {
  leading: InboxRowAction;
  trailing: ["archive", "pin" | "unpin"];
} {
  return {
    leading: chat.unread ? "read" : "unread",
    trailing: ["archive", chat.pinned ? "unpin" : "pin"],
  };
}

/** Swipe actions for inactive accounts in the unified inbox: pin or unpin only. */
export function pinOnlyRowActions(chat: { pinned?: boolean }): InboxSwipeActions {
  return { trailing: [chat.pinned ? "unpin" : "pin"] };
}

/** Every row action, as offered to screen readers. */
export function inboxRowActionList(
  chat: { unread?: boolean; pinned?: boolean },
  pinOnly = false,
): InboxRowAction[] {
  if (pinOnly) return [chat.pinned ? "unpin" : "pin"];
  const { leading, trailing } = inboxRowActions(chat);
  return [leading, ...trailing];
}

export function chatTarget(kind: InboxChatKind, id: string) {
  return kind === "bot" ? { botId: id } : { groupId: id };
}

export function unreadOverrideKey(kind: InboxChatKind, id: string) {
  return `${kind}:${id}`;
}

/** Leaves out chats being archived: the row goes at the tap, and a poll can't bring it back. */
export function withoutArchiving<T extends { id: string }>(
  kind: InboxChatKind,
  chats: T[],
  archiving: ReadonlySet<string>,
): T[] {
  if (archiving.size === 0) return chats;
  return chats.filter((chat) => !archiving.has(unreadOverrideKey(kind, chat.id)));
}

/** Shows read state the user just changed until its request settles, so a poll can't undo it. */
export function applyUnreadOverrides<T extends { id: string; unread?: boolean }>(
  kind: InboxChatKind,
  chats: T[],
  overrides: ReadonlyMap<string, boolean>,
): T[] {
  if (overrides.size === 0) return chats;
  return chats.map((chat) => {
    const unread = overrides.get(unreadOverrideKey(kind, chat.id));
    return unread === undefined || unread === chat.unread ? chat : { ...chat, unread };
  });
}
