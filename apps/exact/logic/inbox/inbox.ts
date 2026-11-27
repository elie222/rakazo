import type { SpaceNavigation } from "@rakazo/contracts";
import {
  avatarIdentitySeed,
  botEyeTone,
  chatUserBubbleColors,
  organicAvatarEyeTilt,
  organicAvatarPath,
  parseBotAvatarValue,
  resolvePersonaColorDef,
} from "@rakazo/core/avatar-art";
import type { Result, Sources } from "../../app.contract.d.ts";
import type { LiveEnd } from "../api/client.ts";
import { KEPT, reply, rpc, rpcStream } from "../api/client.ts";

type Inbox = Result<"inbox">;
type Chat = Inbox["chats"][number];
type Space = SpaceNavigation["spaces"][number];

const ACTIVE = new Set(["queued", "leased", "running", "working"]);

/**
 * What the app's one signal stream last said, for the resource that holds it open. `seq` counts
 * roster signals; every other field counts the Space change signals of that name, so a screen
 * re-reads on the one it cares about without opening a stream of its own.
 */
const QUIET = { seq: 0, connected: false, status: 0, integrations: 0 };
let signals = QUIET;

type SpaceChange = Exclude<keyof typeof QUIET, "seq" | "connected" | "status">;

function isSpaceChange(kind: unknown): kind is SpaceChange {
  return kind === "integrations";
}

export function forgetInbox(): void {
  signals = QUIET;
}

function initial(name: string): string {
  return name.trim().charAt(0).toUpperCase() || "?";
}

/** A bot's still avatar: its organic body, its colour, and which ink its eyes take. */
function botAvatar(id: string, value: string): Chat["avatar"] {
  const parsed = parseBotAvatarValue(value);
  const color = resolvePersonaColorDef(
    id,
    parsed.kind === "color" || parsed.kind === "shape" ? parsed.color : undefined,
  ).hex;
  const seed = avatarIdentitySeed(id);
  return {
    path: organicAvatarPath(seed),
    color,
    eye: botEyeTone(color),
    tilt: organicAvatarEyeTilt(seed),
  };
}

const NO_AVATAR: Chat["avatar"] = { path: "", color: "", eye: "page", tilt: 0 };

function chats(space: Space): Chat[] {
  const bots: Chat[] = space.bots
    .filter((bot) => !bot.parentBotId)
    .map((bot) => ({
      id: bot.id,
      kind: "bot",
      name: bot.name,
      preview: bot.preview,
      unread: bot.unread,
      working: ACTIVE.has(bot.threadStatus ?? bot.status),
      failed: bot.runErrorId != null,
      avatar: botAvatar(bot.id, bot.color),
      bubble: chatUserBubbleColors(bot.color, bot.id)?.background ?? "",
      initial: initial(bot.name),
      pinned: bot.pinned,
      at: Date.parse(bot.updatedAt),
    }));
  const groups: Chat[] = space.groups.map((group) => ({
    id: group.id,
    kind: "group",
    name: group.name,
    preview: group.preview,
    unread: group.unread,
    working: false,
    failed: false,
    avatar: NO_AVATAR,
    bubble: "",
    initial: initial(group.name),
    pinned: group.pinned,
    at: Date.parse(group.updatedAt),
  }));
  // Pinned chats lead; within each part the most recently active is first.
  return [...bots, ...groups].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.at - a.at);
}

export const inboxSources: Pick<Sources, "inbox" | "inboxSignals" | "chooseSpace" | "createBot"> = {
  inbox: async ([signedIn], store) => {
    if (!signedIn) return { spaceId: "", spaceName: "", spaces: [], chats: [] };
    const navigation = await rpc(store, "spaces/list", {});
    const current = navigation.spaces.find((space) => space.id === navigation.current.id);
    return {
      spaceId: navigation.current.id,
      spaceName: navigation.current.name,
      spaces: navigation.spaces.map((space) => ({
        id: space.id,
        name: space.name,
        unread: space.bots.some((bot) => bot.unread) || space.groups.some((group) => group.unread),
      })),
      chats: current ? chats(current) : [],
    };
  },

  // The server signals on connect and whenever something a screen reads may have changed. The
  // counts are the only content: each screen re-reads through its own request.
  inboxSignals: ([signedIn, _attempt], store) => {
    if (!signedIn) return signals;
    return rpcStream(store, "notifications/subscribe", undefined, {
      onEvent: (event) => {
        if (event.type === "roster")
          signals = { ...signals, seq: signals.seq + 1, connected: true, status: 0 };
        else if (isSpaceChange(event.type))
          signals = { ...signals, [event.type]: signals[event.type] + 1 };
      },
      onEnd: (end: LiveEnd) => {
        signals = { ...signals, connected: false, status: end.status };
      },
      value: () => signals,
    });
  },

  chooseSpace: ([spaceId], store) =>
    reply(async () => {
      store.set(KEPT.space, spaceId);
    }),

  createBot: async ([name], store) => {
    let id = "";
    const result = await reply(async () => {
      id = (await rpc(store, "bots/create", { name: name.trim() })).id;
    });
    return { ...result, id };
  },
};
