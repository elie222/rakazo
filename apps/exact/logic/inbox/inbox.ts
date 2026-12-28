import type { SpaceNavigation } from "@rakazo/contracts";
import { affectsAvatarGeneration } from "@rakazo/contracts";
import { GROUP_MEMBER_MAX } from "@rakazo/contracts/groups";
import { chatUserBubbleColors, groupAvatarLayout } from "@rakazo/core/avatar-art";
import { callIsRinging } from "@rakazo/core/call-client";
import { chatSnoozed, chatWoke, nextChatWake } from "@rakazo/core/chat-snooze";
import { needsFirstBot } from "@rakazo/core/first-bot";
import { isRunWorking, previewSnippet } from "@rakazo/core/thread-cards";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { isUnauthorized, KEPT, reply, rpc, rpcStream } from "../api/client.ts";
import { botAvatar, NO_AVATAR } from "../bots/avatar.ts";
import { inboxAvatarUrls } from "../bots/avatar-photo.ts";
import { initial } from "../common/initial.ts";
import { chatGroups } from "./organize.ts";

type Inbox = Result<"inbox">;
type Chat = Inbox["chats"][number];
type Space = SpaceNavigation["spaces"][number];
type Alert = Result<"inboxSignals">["recent"][number];

const ALERT_KINDS = new Set(["completion", "failure", "help", "takeover"]);

/** A stream frame's alert, or null when it carries none the app can show. */
function alertOf(value: unknown, seq: number): Alert | null {
  if (!value || typeof value !== "object") return null;
  const alert = value as Record<string, unknown>;
  const text = (key: string) => (typeof alert[key] === "string" ? (alert[key] as string) : "");
  const read: Alert = {
    seq,
    at: Date.now(),
    kind: text("kind"),
    title: text("title"),
    body: text("body"),
    spaceId: text("spaceId"),
    botId: text("botId"),
    groupId: text("groupId"),
    externalConversationId: text("externalConversationId"),
    threadId: text("threadId"),
  };
  return ALERT_KINDS.has(read.kind) && read.title && read.botId && read.threadId ? read : null;
}

/**
 * What the app's one signal stream last said, for the resource that holds it open. Each field
 * counts the signals of that name, so a screen
 * re-reads on the one it cares about without opening a stream of its own.
 */
const QUIET = {
  seq: 0,
  roster: 0,
  alerts: 0,
  recent: [] as Alert[],
  computerUpdates: 0,
  integrations: 0,
  routines: 0,
  runs: 0,
  meetings: 0,
  meetingCalendar: 0,
  organizations: 0,
  avatarGeneration: 0,
  preferences: 0,
  memory: 0,
  pages: 0,
  messagePins: 0,
  artifacts: 0,
  collections: 0,
  mail: 0,
};
let signals = QUIET;

type SpaceChange = Exclude<keyof typeof QUIET, "seq" | "roster" | "alerts" | "recent">;

function isSpaceChange(kind: unknown): kind is SpaceChange {
  return (
    kind === "computerUpdates" ||
    kind === "integrations" ||
    kind === "routines" ||
    kind === "runs" ||
    kind === "meetings" ||
    kind === "meetingCalendar" ||
    kind === "organizations" ||
    kind === "preferences" ||
    kind === "memory" ||
    kind === "pages" ||
    kind === "messagePins" ||
    kind === "artifacts" ||
    kind === "collections" ||
    kind === "mail"
  );
}

/** The current Space's chats by id, as the inbox last read them. */
let chatNames = new Map<string, string>();

/** A chat's name as the inbox last read it, or "" for one it has not listed. */
export function chatName(id: string): string {
  return chatNames.get(id) ?? "";
}

export function forgetInbox(): void {
  signals = QUIET;
  chatNames = new Map();
}

const PREVIEW_WORDS = 40;

type Member = Space["groups"][number]["members"][number];

const OFFSET = { start: 0, center: 0.5, end: 1 } as const;

/** A group's members as one avatar, placed as the other clients place them. */
export function groupFaces(
  members: readonly Member[],
): Pick<Chat, "faces" | "more" | "memberIds" | "canAddMember"> {
  const { scale, shown, more } = groupAvatarLayout(members);
  return {
    faces: shown.map(({ member, slot }) => ({
      avatar: botAvatar(member.botId, member.color, member.avatarSet),
      x: OFFSET[slot.x] * (1 - scale),
      y: OFFSET[slot.y] * (1 - scale),
      scale,
    })),
    more: more ? `+${more}` : "",
    memberIds: members.map((member) => member.botId),
    canAddMember: members.length < GROUP_MEMBER_MAX,
  };
}

type Listed = Space["bots" | "groups"][number];

/** Where the chat sits in the list and whether it is snoozed, as of `now`. */
function placement(
  chat: Listed,
  now: number,
): Pick<Chat, "pinned" | "sectionId" | "wake" | "woke"> {
  const wake = chat.snoozedUntil ? Date.parse(chat.snoozedUntil) : 0;
  return {
    pinned: chat.pinned,
    sectionId: chat.sectionId ?? "",
    wake: Number.isNaN(wake) ? 0 : wake,
    woke: chatWoke(chat, now),
  };
}

/** A Space's chats in the server's order, as the other clients list them: its bots, then its groups. */
function chats(space: Space, now: number): Chat[] {
  const bots = listedBots(space).map((bot) => {
    const status = bot.threadStatus ?? bot.status;
    const chat: Chat = {
      id: bot.id,
      kind: "bot",
      name: bot.name,
      preview: previewSnippet(bot.preview, PREVIEW_WORDS),
      unread: bot.unread,
      working: isRunWorking(status) || status === "working",
      avatar: botAvatar(bot.id, bot.color, bot.avatarSet),
      bubble: chatUserBubbleColors(bot.color, bot.id)?.background ?? "",
      initial: initial(bot.name),
      at: Date.parse(bot.updatedAt),
      faces: [],
      more: "",
      memberIds: [],
      canAddMember: false,
      ...placement(bot, now),
    };
    return chat;
  });
  const groups = space.groups.map((group) => {
    const chat: Chat = {
      id: group.id,
      kind: "group",
      name: group.name,
      preview:
        previewSnippet(group.preview, PREVIEW_WORDS) ||
        group.members.map((member) => member.name).join(", "),
      unread: group.unread,
      working: false,
      avatar: NO_AVATAR,
      bubble: "",
      initial: initial(group.name),
      at: Date.parse(group.updatedAt),
      ...groupFaces(group.members),
      ...placement(group, now),
    };
    return chat;
  });
  return [...bots, ...groups];
}

/** A Space's bots the chat list shows: those no other bot made. */
function listedBots(space: Space): Space["bots"] {
  return space.bots.filter((bot) => !bot.parentBotId);
}

/**
 * The account's other Spaces for the app's badge: their unread chats that are not snoozed, and
 * when the next of their snoozed chats wakes (0 for none).
 */
function elsewhere(navigation: SpaceNavigation, now: number): { unread: number; wake: number } {
  const others = navigation.spaces
    .filter((space) => space.id !== navigation.current.id)
    .flatMap((space) => [...listedBots(space), ...space.groups]);
  return {
    unread: others.filter((chat) => chat.unread && !chatSnoozed(chat, now)).length,
    wake: nextChatWake(others, now) ?? 0,
  };
}

/** The chat last open in each Space, kept for the next launch. */
function keptChats(store: Store): Record<string, string> {
  try {
    const kept: unknown = JSON.parse(store.get(KEPT.chats) ?? "{}");
    if (!kept || typeof kept !== "object" || Array.isArray(kept)) return {};
    return Object.fromEntries(
      Object.entries(kept).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

async function readNavigation(store: Store, space: string | null): Promise<SpaceNavigation> {
  const token = store.get(KEPT.token);
  try {
    return await rpc(store, "spaces/list", {}, { space, token });
  } catch (error) {
    if (!space || !isUnauthorized(error)) throw error;
    // The API answers 401 both for a revoked session and for a Space we can no longer enter.
    // Only a successful unscoped read allows us to change the selection.
    const navigation = await rpc(store, "spaces/list", {}, { space: null, token });
    if (store.get(KEPT.space) === space && store.get(KEPT.token) === token)
      store.forget(KEPT.space);
    return navigation;
  }
}

export const inboxSources: Pick<Sources, "inbox" | "inboxSignals" | "chooseSpace" | "keepChat"> = {
  inbox: async ([signedIn, avatarEpoch], store) => {
    if (!signedIn)
      return {
        avatarEpoch,
        avatarUrls: [],
        requestedSpace: "",
        spaceId: "",
        spaceName: "",
        spaces: [],
        chats: [],
        otherChats: [],
        bots: [],
        incomingCalls: [],
        sections: [],
        groups: [],
        nextWake: 0,
        lastChat: "",
        firstBotDue: false,
        otherUnread: 0,
      };
    const requestedSpace = store.get(KEPT.space);
    const navigation = await readNavigation(store, requestedSpace);
    const current = navigation.spaces.find((space) => space.id === navigation.current.id);
    const listed = current ? chats(current, Date.now()) : [];
    const bots = (current?.bots ?? []).map(({ id, name, color, avatarSet, conversationMode }) => ({
      privateChat: conversationMode === "private",
      id,
      name,
      color,
      avatarSet: avatarSet ?? "",
    }));
    const incomingCalls = (navigation.current.bots ?? []).flatMap((bot) => {
      const call = bot.incomingCall;
      if (bot.parentBotId || !call || !callIsRinging(call)) return [];
      return [
        {
          id: call.callId,
          botId: bot.id,
          botName: bot.name,
          avatar: botAvatar(bot.id, bot.color, bot.avatarSet),
          reason: call.reason,
          expiresAt: call.expiresAt,
          deadline: Date.parse(call.expiresAt),
        },
      ];
    });
    chatNames = new Map([...bots, ...listed].map((chat) => [chat.id, chat.name]));
    const sections = (current?.botSections ?? []).map(({ id, name }) => ({ id, name }));
    const kept = keptChats(store)[navigation.current.id] ?? "";
    const grouped = chatGroups(listed, sections);
    const other = elsewhere(navigation, Date.now());
    return {
      avatarEpoch,
      avatarUrls: inboxAvatarUrls({ bots, chats: listed, incomingCalls }),
      requestedSpace: requestedSpace ?? "",
      spaceId: navigation.current.id,
      spaceName: navigation.current.name,
      spaces: navigation.spaces.map((space) => ({
        id: space.id,
        name: space.name,
      })),
      chats: listed,
      otherChats: navigation.spaces
        .filter((space) => space.id !== navigation.current.id)
        .flatMap((space) =>
          [
            ...listedBots(space).map(({ id, name }) => ({ id, name, kind: "bot" })),
            ...space.groups.map(({ id, name }) => ({ id, name, kind: "group" })),
          ].map((chat) => ({
            key: `${space.id}:${chat.kind}:${chat.id}`,
            kind: "conversation",
            label: space.name,
            title: chat.name,
            preview: "",
            chatKind: chat.kind,
            chatId: chat.id,
            spaceId: space.id,
            messageId: "",
            routineId: "",
          })),
        ),
      bots,
      incomingCalls,
      sections,
      ...grouped,
      nextWake:
        grouped.nextWake && other.wake
          ? Math.min(grouped.nextWake, other.wake)
          : grouped.nextWake || other.wake,
      lastChat: listed.some((chat) => chat.id === kept) ? kept : "",
      // The alpha talks only to servers that say whether a first bot is due.
      firstBotDue: navigation.firstBotDue === true && needsFirstBot(navigation),
      otherUnread: other.unread,
    };
  },

  // The server signals on connect and whenever something a screen reads may have changed. The
  // counts are the only content: each screen re-reads through its own request.
  inboxSignals: ([signedIn, _attempt], store) => {
    let ended = false;
    let status = 0;
    let opening = true;
    if (!signedIn) return { ...signals, ended, status };
    return rpcStream(store, "notifications/subscribe", undefined, {
      onEvent: (event) => {
        if (event.type === "roster") {
          signals = {
            ...signals,
            seq: signals.seq + 1,
            roster: signals.roster + 1,
            integrations: signals.integrations + Number(opening),
            organizations: signals.organizations + Number(opening),
            routines: signals.routines + Number(opening),
            runs: signals.runs + Number(opening),
            avatarGeneration: signals.avatarGeneration + Number(opening),
            preferences: signals.preferences + Number(opening),
            memory: signals.memory + Number(opening),
            messagePins: signals.messagePins + Number(opening),
            meetings: signals.meetings + Number(opening),
            meetingCalendar: signals.meetingCalendar + Number(opening),
          };
          opening = false;
        } else if (event.type === "alert") {
          const alert = alertOf(event.alert, signals.alerts + 1);
          if (alert)
            signals = {
              ...signals,
              seq: signals.seq + 1,
              alerts: alert.seq,
              recent: [...signals.recent.filter((prior) => alert.at - prior.at < 60_000), alert],
            };
        } else {
          if (affectsAvatarGeneration(event.type))
            signals = { ...signals, avatarGeneration: signals.avatarGeneration + 1 };
          if (isSpaceChange(event.type))
            signals = { ...signals, [event.type]: signals[event.type] + 1 };
        }
      },
      onEnd: (end) => {
        status ||= end.status;
        ended = true;
      },
      value: () => ({ ...signals, ended, status }),
    });
  },

  keepChat: ([spaceId, chatId], store) =>
    reply(async () => {
      if (spaceId)
        store.set(KEPT.chats, JSON.stringify({ ...keptChats(store), [spaceId]: chatId }));
    }),

  chooseSpace: ([spaceId], store) =>
    reply(async () => {
      store.set(KEPT.space, spaceId);
    }),
};
