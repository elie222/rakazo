import type { SpaceNavigation } from "@rakazo/contracts";
import { chatUserBubbleColors, groupAvatarLayout } from "@rakazo/core/avatar-art";
import { chatWoke } from "@rakazo/core/chat-snooze";
import { needsFirstBot } from "@rakazo/core/first-bot";
import { isRunWorking, previewSnippet } from "@rakazo/core/thread-cards";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { isUnauthorized, KEPT, reply, rpc, rpcStream } from "../api/client.ts";
import { botAvatar, NO_AVATAR } from "../bots/avatar.ts";
import { initial } from "../common/initial.ts";
import { chatGroups } from "./organize.ts";

type Inbox = Result<"inbox">;
type Chat = Inbox["chats"][number];
type Space = SpaceNavigation["spaces"][number];

/**
 * What the app's one signal stream last said, for the resource that holds it open. `seq` counts
 * roster signals; every other field counts the signals of that name, so a screen
 * re-reads on the one it cares about without opening a stream of its own.
 */
const QUIET = {
  seq: 0,
  computerUpdates: 0,
  integrations: 0,
  routines: 0,
  organizations: 0,
  pages: 0,
  artifacts: 0,
  board: 0,
};
let signals = QUIET;

type SpaceChange = Exclude<keyof typeof QUIET, "seq">;

function isSpaceChange(kind: unknown): kind is SpaceChange {
  return (
    kind === "computerUpdates" ||
    kind === "integrations" ||
    kind === "routines" ||
    kind === "organizations" ||
    kind === "pages" ||
    kind === "artifacts" ||
    kind === "board"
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
export function groupFaces(members: readonly Member[]): Pick<Chat, "faces" | "more"> {
  const { scale, shown, more } = groupAvatarLayout(members);
  return {
    faces: shown.map(({ member, slot }) => ({
      avatar: botAvatar(member.botId, member.color),
      x: OFFSET[slot.x] * (1 - scale),
      y: OFFSET[slot.y] * (1 - scale),
      scale,
    })),
    more: more ? `+${more}` : "",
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
  const bots = space.bots
    .filter((bot) => !bot.parentBotId)
    .map((bot) => {
      const status = bot.threadStatus ?? bot.status;
      const chat: Chat = {
        id: bot.id,
        kind: "bot",
        name: bot.name,
        preview: previewSnippet(bot.preview, PREVIEW_WORDS),
        unread: bot.unread,
        working: isRunWorking(status) || status === "working",
        avatar: botAvatar(bot.id, bot.color),
        bubble: chatUserBubbleColors(bot.color, bot.id)?.background ?? "",
        initial: initial(bot.name),
        at: Date.parse(bot.updatedAt),
        faces: [],
        more: "",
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

async function readNavigation(store: Store): Promise<SpaceNavigation> {
  const space = store.get(KEPT.space);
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
  inbox: async ([signedIn], store) => {
    if (!signedIn)
      return {
        spaceId: "",
        spaceName: "",
        spaces: [],
        chats: [],
        bots: [],
        sections: [],
        groups: [],
        nextWake: 0,
        lastChat: "",
        firstBotDue: false,
      };
    const navigation = await readNavigation(store);
    const current = navigation.spaces.find((space) => space.id === navigation.current.id);
    const listed = current ? chats(current, Date.now()) : [];
    const bots = (current?.bots ?? []).map(({ id, name }) => ({ id, name }));
    chatNames = new Map([...bots, ...listed].map((chat) => [chat.id, chat.name]));
    const sections = (current?.botSections ?? []).map(({ id, name }) => ({ id, name }));
    const kept = keptChats(store)[navigation.current.id] ?? "";
    return {
      spaceId: navigation.current.id,
      spaceName: navigation.current.name,
      spaces: navigation.spaces.map((space) => ({
        id: space.id,
        name: space.name,
      })),
      chats: listed,
      bots,
      sections,
      ...chatGroups(listed, sections),
      lastChat: listed.some((chat) => chat.id === kept) ? kept : "",
      // The alpha talks only to servers that say whether a first bot is due.
      firstBotDue: navigation.firstBotDue === true && needsFirstBot(navigation),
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
            integrations: signals.integrations + Number(opening),
            routines: signals.routines + Number(opening),
          };
          opening = false;
        } else if (isSpaceChange(event.type))
          signals = { ...signals, [event.type]: signals[event.type] + 1 };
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
