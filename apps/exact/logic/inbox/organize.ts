import { groupBotsForSidebar } from "@rakazo/core/bot-sections";
import type { SnoozePreset } from "@rakazo/core/chat-snooze";
import { SNOOZE_PRESETS, snoozePresetTime } from "@rakazo/core/chat-snooze";
import type { Overlay, Result, Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";
import { threadTarget } from "../thread/thread-store.ts";

type Inbox = Result<"inbox">;
type Chat = Inbox["chats"][number];
type Section = Inbox["sections"][number];

function snoozed(chat: Chat): boolean {
  return chat.wake > 0 && !chat.woke;
}

/**
 * The list as the web's sidebar groups one Space: pinned chats as tiles, then each section and the
 * chats in none, and the snoozed chats last, soonest to wake first. Sections stay listed when empty
 * so a chat can still be moved into them.
 */
export function chatGroups(
  chats: readonly Chat[],
  sections: readonly Section[],
): Pick<Inbox, "groups" | "nextWake"> {
  const listed = chats.filter((chat) => !snoozed(chat));
  const grouped = groupBotsForSidebar(
    listed.map((chat) => ({ chat, pinned: chat.pinned, sectionId: chat.sectionId || null })),
    sections,
    { includeEmptySections: listed.length > 0 },
  );
  if (sections.length > 0 && listed.length > 0 && !grouped.some((g) => g.key === "unassigned"))
    grouped.push({ key: "unassigned", title: "Unassigned", bots: [] });
  const groups: Inbox["groups"] = grouped.map((group) => ({
    key: group.key,
    // Without sections the chats after the pinned tiles are simply the Space's.
    title:
      group.key === "pinned" || (group.key === "unassigned" && sections.length === 0)
        ? ""
        : (group.title ?? ""),
    tiles: group.key === "pinned",
    chats: group.bots.map((entry) => entry.chat),
  }));
  const asleep = chats.filter(snoozed).sort((a, b) => a.wake - b.wake);
  if (asleep.length > 0)
    groups.push({ key: "snoozed", title: "Snoozed", tiles: false, chats: asleep });
  return { groups, nextWake: asleep[0]?.wake ?? 0 };
}

function presetWake(preset: string, now: number): number {
  return SNOOZE_PRESETS.includes(preset as SnoozePreset)
    ? snoozePresetTime(preset as SnoozePreset, new Date(now)).getTime()
    : 0;
}

type Store = Parameters<typeof rpc>[0];

function update(
  store: Store,
  space: string,
  kind: string,
  id: string,
  change: { pinned?: boolean; sectionId?: string | null },
) {
  return kind === "group"
    ? rpc(store, "groups/update", { groupId: id, ...change }, { space })
    : rpc(store, "bots/update", { botId: id, ...change }, { space });
}

// Each write takes the Space it was chosen in, which a queued one may no longer have selected.
export const organizeSources: Pick<
  Sources,
  "pinChat" | "markChat" | "snoozeChat" | "moveChat" | "archiveChat"
> = {
  pinChat: ([space, kind, id, pinned], store) =>
    reply(async () => {
      await update(store, space, kind, id, { pinned });
    }),

  markChat: ([space, kind, id, unread], store) =>
    reply(async () => {
      await rpc(store, unread ? "threads/markUnread" : "threads/markRead", threadTarget(kind, id), {
        space,
      });
    }),

  // `preset` is one of the snooze presets, or "" to wake the chat now; `now` is when it was chosen.
  snoozeChat: ([space, kind, id, preset, now], store) =>
    reply(async () => {
      const wake = presetWake(preset, now);
      await rpc(
        store,
        "threads/snooze",
        { ...threadTarget(kind, id), until: wake ? new Date(wake).toISOString() : null },
        { space },
      );
    }),

  moveChat: ([space, kind, id, sectionId], store) =>
    reply(async () => {
      await update(store, space, kind, id, { sectionId: sectionId || null });
    }),

  archiveChat: ([space, kind, id], store) =>
    reply(async () => {
      if (kind === "group") await rpc(store, "groups/archive", { groupId: id }, { space });
      else await rpc(store, "bots/archive", { botId: id }, { space });
    }),
};

type Change = (chat: Chat) => Chat | null;

/** What a write does to its chat, or undefined for a write that is not the chat list's. */
function changeOf(source: string, args: readonly unknown[]): Change | undefined {
  if (source === "pinChat") return (chat) => ({ ...chat, pinned: args[3] as boolean });
  // A read ends a snooze that has woken, as the server does; one still ahead stays.
  if (source === "markChat")
    return (chat) =>
      args[3]
        ? { ...chat, unread: true }
        : { ...chat, unread: false, ...(chat.woke ? { woke: false, wake: 0 } : {}) };
  if (source === "snoozeChat")
    return (chat) => ({
      ...chat,
      wake: presetWake(args[3] as string, args[4] as number),
      woke: false,
    });
  if (source === "moveChat") return (chat) => ({ ...chat, sectionId: args[3] as string });
  if (source === "archiveChat") return () => null;
  return undefined;
}

/** Shows a chat list write at once, and over an answer that does not have it yet. */
export const inboxOverlay: Overlay = (source, _args, answer, writes) => {
  if (source !== "inbox") return undefined;
  const shown = answer as Inbox;
  let chats: Chat[] = shown.chats;
  let changed = false;
  for (const write of writes) {
    // A refused write shows nothing: the list goes back to what the server has.
    if ((write.reply as { error?: string } | undefined)?.error) continue;
    const change = changeOf(write.source, write.args as readonly unknown[]);
    if (!change) continue;
    const [, kind, id] = write.args as unknown as [string, string, string];
    const at = chats.findIndex((chat) => chat.id === id && chat.kind === kind);
    if (at < 0) continue;
    const before = chats[at] as Chat;
    const after = change(before);
    if (after && JSON.stringify(after) === JSON.stringify(before)) continue;
    // The server has not caught up yet.
    if (write.answered) write.keep();
    chats = after
      ? chats.map((chat, index) => (index === at ? after : chat))
      : chats.filter((_, index) => index !== at);
    changed = true;
  }
  if (!changed) return undefined;
  return { ...shown, chats, ...chatGroups(chats, shown.sections) } as never;
};
