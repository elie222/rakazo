import type { SpaceNavigation } from "@rakazo/contracts";
import { chatUserBubbleColors } from "@rakazo/core/avatar-art";
import { isRunWorking } from "@rakazo/core/thread-cards";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { isUnauthorized, KEPT, reply, rpc, rpcStream } from "../api/client.ts";
import { botAvatar, NO_AVATAR } from "../bots/avatar.ts";
import { initial } from "../common/initial.ts";

type Inbox = Result<"inbox">;
type Chat = Inbox["chats"][number];
type Space = SpaceNavigation["spaces"][number];

/**
 * What the app's one signal stream last said, for the resource that holds it open. `seq` counts
 * roster signals; every other field counts the Space change signals of that name, so a screen
 * re-reads on the one it cares about without opening a stream of its own.
 */
const QUIET = { seq: 0, computerUpdates: 0, integrations: 0, routines: 0 };
let signals = QUIET;

type SpaceChange = Exclude<keyof typeof QUIET, "seq">;

function isSpaceChange(kind: unknown): kind is SpaceChange {
  return kind === "computerUpdates" || kind === "integrations" || kind === "routines";
}

export function forgetInbox(): void {
  signals = QUIET;
}

/** A preview as one clean line: what is left of Markdown's marks goes, and its line breaks. */
function previewLine(text: string): string {
  return text
    .replace(/```\w*|`/g, "")
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(^|\s)(#{1,6}|[-*_]{3,}|\|)(?=\s|$)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

type Member = Space["groups"][number]["members"][number];

/**
 * A group's members as one avatar, placed as the other clients place them: two on a diagonal,
 * three in a triangle, and past three the first two beside a count of the rest.
 */
function groupFaces(members: readonly Member[]): Pick<Chat, "faces" | "more"> {
  const face = (member: Member, x: number, y: number, scale: number) => ({
    avatar: botAvatar(member.botId, member.color),
    x,
    y,
    scale,
  });
  const [first, second, third] = members;
  if (!first) return { faces: [], more: "" };
  if (!second) return { faces: [face(first, 0, 0, 1)], more: "" };
  if (members.length === 2)
    return { faces: [face(first, 0, 0, 0.65), face(second, 0.35, 0.35, 0.65)], more: "" };
  const top = face(first, 0.23, 0, 0.54);
  const left = face(second, 0, 0.46, 0.54);
  return members.length === 3 && third
    ? { faces: [top, left, face(third, 0.46, 0.46, 0.54)], more: "" }
    : { faces: [top, left], more: `+${members.length - 2}` };
}

/** A Space's chats. Pinned ones lead; within each part the most recently active is first. */
function chats(space: Space): Chat[] {
  const bots = space.bots
    .filter((bot) => !bot.parentBotId)
    .map((bot) => {
      const status = bot.threadStatus ?? bot.status;
      const chat: Chat = {
        id: bot.id,
        kind: "bot",
        name: bot.name,
        preview: previewLine(bot.preview),
        unread: bot.unread,
        working: isRunWorking(status) || status === "working",
        avatar: botAvatar(bot.id, bot.color),
        bubble: chatUserBubbleColors(bot.color, bot.id)?.background ?? "",
        initial: initial(bot.name),
        at: Date.parse(bot.updatedAt),
        faces: [],
        more: "",
      };
      return { chat, pinned: bot.pinned };
    });
  const groups = space.groups.map((group) => {
    const chat: Chat = {
      id: group.id,
      kind: "group",
      name: group.name,
      preview: previewLine(group.preview) || group.members.map((member) => member.name).join(", "),
      unread: group.unread,
      working: false,
      avatar: NO_AVATAR,
      bubble: "",
      initial: initial(group.name),
      at: Date.parse(group.updatedAt),
      ...groupFaces(group.members),
    };
    return { chat, pinned: group.pinned };
  });
  return [...bots, ...groups]
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.chat.at - a.chat.at)
    .map((entry) => entry.chat);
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

export const inboxSources: Pick<Sources, "inbox" | "inboxSignals" | "chooseSpace"> = {
  inbox: async ([signedIn], store) => {
    if (!signedIn) return { spaceId: "", spaceName: "", spaces: [], chats: [] };
    const navigation = await readNavigation(store);
    const current = navigation.spaces.find((space) => space.id === navigation.current.id);
    return {
      spaceId: navigation.current.id,
      spaceName: navigation.current.name,
      spaces: navigation.spaces.map((space) => ({
        id: space.id,
        name: space.name,
      })),
      chats: current ? chats(current) : [],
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

  chooseSpace: ([spaceId], store) =>
    reply(async () => {
      store.set(KEPT.space, spaceId);
    }),
};
