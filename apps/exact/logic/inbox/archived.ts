import type { Result, Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";
import { botAvatar, NO_AVATAR } from "../bots/avatar.ts";
import { initial } from "../common/initial.ts";
import { groupFaces } from "./inbox.ts";

type Chat = Result<"archivedChats">["chats"][number];

const PLACED = {
  preview: "",
  unread: false,
  working: false,
  pinned: false,
  sectionId: "",
  wake: 0,
  woke: false,
};

export const archivedSources: Pick<Sources, "archivedChats" | "restoreChat"> = {
  archivedChats: async ([signedIn, space], store) => {
    if (!signedIn || !space) return { chats: [] };
    const [bots, groups] = await Promise.all([
      rpc(store, "bots/listArchived", {}, { space }),
      rpc(store, "groups/listArchived", {}, { space }),
    ]);
    const chats: Chat[] = [
      ...bots
        .filter((bot) => !bot.parentBotId)
        .map((bot) => ({
          ...PLACED,
          id: bot.id,
          kind: "bot",
          name: bot.name,
          avatar: botAvatar(bot.id, bot.color, bot.avatarSet),
          bubble: "",
          initial: initial(bot.name),
          at: Date.parse(bot.updatedAt),
          faces: [],
          more: "",
          memberIds: [],
          canAddMember: false,
        })),
      ...groups.map((group) => ({
        ...PLACED,
        id: group.id,
        kind: "group",
        name: group.name,
        avatar: NO_AVATAR,
        bubble: "",
        initial: initial(group.name),
        at: Date.parse(group.updatedAt),
        ...groupFaces(group.members),
      })),
    ];
    return { chats };
  },

  restoreChat: ([space, kind, id], store) =>
    reply(async () => {
      if (kind === "group") await rpc(store, "groups/restore", { groupId: id }, { space });
      else await rpc(store, "bots/restore", { botId: id }, { space });
    }),
};
