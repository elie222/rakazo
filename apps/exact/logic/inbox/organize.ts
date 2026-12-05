import type { RosterDropTarget } from "@rakazo/core/bot-sections";
import { groupBotsForSidebar, resolveRosterDrop } from "@rakazo/core/bot-sections";
import type { SnoozePreset } from "@rakazo/core/chat-snooze";
import { chatSnoozed, SNOOZE_PRESETS, snoozePresetTime } from "@rakazo/core/chat-snooze";
import type { Overlay, Result, Sources } from "../../app.contract.d.ts";
import { KEPT, Refusal, reply, rethrowBake, rpc, serverBase } from "../api/client.ts";
import { threadTarget, updateOpenGroup } from "../thread/thread-store.ts";

type Inbox = Result<"inbox">;
type Chat = Inbox["chats"][number];
type Section = Inbox["sections"][number];

const SECTION_KEY = "section:";

function snoozed(chat: Chat): boolean {
  return chat.wake > 0 && !chat.woke;
}

/**
 * The list as the web's sidebar groups one Space: pinned chats as tiles, then each section and the
 * chats in none, and the snoozed chats last. Sections stay listed when empty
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
    sectionId: group.key.startsWith(SECTION_KEY) ? group.key.slice(SECTION_KEY.length) : "",
    // Without sections the chats after the pinned tiles are simply the Space's.
    title:
      group.key === "pinned" || (group.key === "unassigned" && sections.length === 0)
        ? ""
        : (group.title ?? ""),
    tiles: group.key === "pinned",
    chats: group.bots.map((entry) => entry.chat),
  }));
  const asleep = chats.filter(snoozed);
  if (asleep.length > 0)
    groups.push({ key: "snoozed", title: "Snoozed", sectionId: "", tiles: false, chats: asleep });
  return { groups, nextWake: asleep.length > 0 ? Math.min(...asleep.map((chat) => chat.wake)) : 0 };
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

type SpaceRoster = Awaited<ReturnType<typeof readRoster>>;

function placeBot<T extends { id: string }>(
  bots: T[],
  botId: string,
  targetId: string,
  side: string,
): T[] {
  const from = bots.findIndex((bot) => bot.id === botId);
  const target = bots.findIndex((bot) => bot.id === targetId);
  if (from < 0 || target < 0 || from === target) return bots;
  const to = target + Number(side === "after") - Number(from < target);
  if (from === to) return bots;
  const ordered = [...bots];
  const [bot] = ordered.splice(from, 1);
  if (!bot) return bots;
  ordered.splice(to, 0, bot);
  return ordered;
}

async function readRoster(store: Store, space: string, base: string, token: string) {
  const navigation = await rpc(store, "spaces/list", {}, { space, base, token });
  return navigation.spaces.find((entry) => entry.id === space);
}

function dropTarget(
  roster: NonNullable<SpaceRoster>,
  kind: string,
  id: string,
  now: number,
): RosterDropTarget | undefined {
  if (kind === "section")
    return !id || roster.botSections?.some((section) => section.id === id)
      ? { kind, sectionId: id || null }
      : undefined;
  if (kind === "bot") {
    const chat = roster.bots.find((bot) => bot.id === id);
    if (chat && !chat.parentBotId && !chatSnoozed(chat, now)) return { kind, chat };
  }
  if (kind === "group") {
    const group = roster.groups.find((chat) => chat.id === id);
    if (group && !chatSnoozed(group, now))
      return { kind, chat: { id, memberIds: group.members.map((member) => member.botId) } };
  }
}

// Each write takes the Space it was chosen in, which a queued one may no longer have selected.
export const organizeSources: Pick<
  Sources,
  | "pinChat"
  | "markChat"
  | "snoozeChat"
  | "moveChat"
  | "dropRosterBot"
  | "archiveChat"
  | "createSection"
  | "renameSection"
  | "deleteSection"
  | "duplicateChat"
  | "clearChat"
  | "deleteChat"
  | "removal"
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

  dropRosterBot: ([space, botId, kind, id, side], store) =>
    reply(async () => {
      const base = serverBase(store);
      const token = store.get(KEPT.token);
      if (!space || !token) throw new Refusal("Open the Space again.");
      const roster = await readRoster(store, space, base, token);
      const dragged = roster?.bots.find((bot) => bot.id === botId);
      const now = Date.now();
      if (!roster || !dragged || dragged.parentBotId || chatSnoozed(dragged, now))
        throw new Refusal("This chat can’t be moved there.");
      const target = dropTarget(roster, kind, id, now);
      if (token !== store.get(KEPT.token) || base !== serverBase(store))
        throw new Refusal("Open the Space again.");
      if (!target) throw new Refusal("This chat can’t be moved there.");
      const action = resolveRosterDrop({ dragged, target, sameList: true });
      if (!action) throw new Refusal("This chat can’t be moved there.");
      const scope = { space, base, token };
      if (action.action === "reorder") {
        const order = placeBot(roster.bots, botId, action.targetBotId, side);
        if (order !== roster.bots)
          await rpc(store, "bots/reorder", { botIds: order.map((bot) => bot.id) }, scope);
      } else if (action.action === "move") {
        await rpc(store, "bots/update", { botId, sectionId: action.sectionId }, scope);
      } else if (action.action === "join") {
        const group = await rpc(
          store,
          "groups/update",
          {
            groupId: action.groupId,
            botIds: action.botIds,
            expectedBotIds: action.botIds.slice(0, -1),
          },
          scope,
        );
        if (token === store.get(KEPT.token) && base === serverBase(store)) updateOpenGroup(group);
      }
    }),

  archiveChat: ([space, kind, id], store) =>
    reply(async () => {
      if (kind === "group") await rpc(store, "groups/archive", { groupId: id }, { space });
      else await rpc(store, "bots/archive", { botId: id }, { space });
    }),

  // A new section takes the chat it was made from.
  createSection: ([space, kind, id, name], store) =>
    reply(async () => {
      await rpc(
        store,
        "botSections/create",
        { ...threadTarget(kind, id), name: name.trim() },
        { space },
      );
    }),

  renameSection: ([space, sectionId, name], store) =>
    reply(async () => {
      await rpc(store, "botSections/update", { sectionId, name: name.trim() }, { space });
    }),

  // Its chats are kept and leave the section.
  deleteSection: ([space, sectionId], store) =>
    reply(async () => {
      await rpc(store, "botSections/remove", { sectionId }, { space });
    }),

  duplicateChat: async ([space, kind, id], store) => {
    let copy = "";
    const answer = await reply(async () => {
      copy = (
        kind === "group"
          ? await rpc(store, "groups/duplicate", { groupId: id }, { space })
          : await rpc(store, "bots/duplicate", { botId: id }, { space })
      ).id;
    });
    const created: Result<"duplicateChat"> = { ...answer, id: copy };
    return created;
  },

  // An open chat empties when the server's event for it arrives.
  clearChat: ([space, kind, id], store) =>
    reply(async () => {
      await rpc(store, "threads/clear", threadTarget(kind, id), { space });
    }),

  deleteChat: ([space, kind, id, deleteMemories], store) =>
    reply(async () => {
      if (kind === "group") await rpc(store, "groups/remove", { groupId: id }, { space });
      else await rpc(store, "bots/remove", { botId: id, deleteMemories }, { space });
    }),

  // A failed read still lets the bot be deleted, naming what may go with it.
  removal: async ([botId], store) => {
    if (!botId) return { ready: true, warning: "" };
    try {
      return {
        ready: true,
        warning: removalWarning(await rpc(store, "bots/removePreview", { botId })),
      };
    } catch (error) {
      rethrowBake(error);
      return { ready: true, warning: removalWarning(null) };
    }
  },
};

/** The groups deleting a bot also deletes, as the other clients word them; null when unknown. */
function removalWarning(groups: readonly { name: string }[] | null): string {
  if (groups === null)
    return "Groups left with fewer than two bots are deleted too, including their messages, files, and pages.";
  if (groups.length === 0) return "";
  const names = groups.map((group) => group.name).join(", ");
  return groups.length === 1
    ? `The group ${names} will be deleted too, including its messages, files, and pages.`
    : `The groups ${names} will be deleted too, including their messages, files, and pages.`;
}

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
  if (source === "archiveChat" || source === "deleteChat") return () => null;
  return undefined;
}

/** What a write does to the Space's sections, or undefined for a write that is not a section's. */
function sectionChange(
  source: string,
  args: readonly unknown[],
): ((sections: Section[]) => Section[]) | undefined {
  const [, sectionId, name] = args as [string, string, string];
  if (source === "renameSection")
    return (sections) =>
      sections.map((section) =>
        section.id === sectionId ? { ...section, name: name.trim() } : section,
      );
  if (source === "deleteSection")
    return (sections) => sections.filter((section) => section.id !== sectionId);
  return undefined;
}

/** Shows a chat list write at once, and over an answer that does not have it yet. */
export const inboxOverlay: Overlay = (source, _args, answer, writes) => {
  if (source !== "inbox") return undefined;
  const shown = answer as Inbox;
  let chats: Chat[] = shown.chats;
  let sections: Section[] = shown.sections;
  let changed = false;
  for (const write of writes) {
    // A refused write shows nothing: the list goes back to what the server has.
    if ((write.reply as { error?: string } | undefined)?.error) continue;
    const args = write.args as readonly unknown[];
    if (write.source === "dropRosterBot") {
      const [space, botId, kind, id, side] = args as [string, string, string, string, string];
      if (space !== shown.spaceId || kind === "group") continue;
      const chat = chats.find((chat) => chat.id === botId && chat.kind === "bot");
      const neighbor = chats.find((chat) => chat.id === id && chat.kind === "bot");
      if (!chat || snoozed(chat)) continue;
      const withSection = (chat: Chat) => ({ ...chat, sectionId: chat.sectionId || null });
      const target =
        kind === "section"
          ? ({ kind, sectionId: id || null } as const)
          : neighbor && !snoozed(neighbor)
            ? ({ kind: "bot", chat: withSection(neighbor) } as const)
            : undefined;
      if (!target) continue;
      const action = resolveRosterDrop({ dragged: withSection(chat), target, sameList: true });
      const reordered =
        action?.action === "reorder"
          ? placeBot(chats, botId, action.targetBotId, side)
          : action?.action === "move"
            ? chats.map((entry) =>
                entry === chat ? { ...entry, sectionId: action.sectionId ?? "" } : entry,
              )
            : chats;
      if (reordered === chats) continue;
      if (write.answered) write.keep();
      chats = reordered;
      changed = true;
      continue;
    }
    const sectioned = sectionChange(write.source, args);
    if (sectioned) {
      const after = sectioned(sections);
      if (JSON.stringify(after) === JSON.stringify(sections)) continue;
      if (write.answered) write.keep();
      sections = after;
      // A deleted section's chats stay, under no section.
      chats = chats.map((chat) =>
        chat.sectionId && !after.some((section) => section.id === chat.sectionId)
          ? { ...chat, sectionId: "" }
          : chat,
      );
      changed = true;
      continue;
    }
    const change = changeOf(write.source, args);
    if (!change) continue;
    const [, kind, id] = args as [string, string, string];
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
  const next: Inbox = { ...shown, chats, sections, ...chatGroups(chats, sections) };
  return next as never;
};

/** Takes a restored or deleted chat out of the archived list at once. */
export const archivedOverlay: Overlay = (source, _args, answer, writes) => {
  if (source !== "archivedChats") return undefined;
  const shown = answer as Result<"archivedChats">;
  let chats = shown.chats;
  for (const write of writes) {
    if (write.source !== "restoreChat" && write.source !== "deleteChat") continue;
    if ((write.reply as { error?: string } | undefined)?.error) continue;
    const [, kind, id] = write.args as unknown as [string, string, string];
    if (!chats.some((chat) => chat.id === id && chat.kind === kind)) continue;
    if (write.answered) write.keep();
    chats = chats.filter((chat) => !(chat.id === id && chat.kind === kind));
  }
  if (chats === shown.chats) return undefined;
  const next: Result<"archivedChats"> = { chats };
  return next as never;
};
