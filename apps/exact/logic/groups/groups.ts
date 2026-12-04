import type { ListedBot } from "@rakazo/contracts";
import { defaultGroupName, GROUP_MEMBER_MAX, GROUP_MEMBER_MIN } from "@rakazo/contracts/groups";
import type { Result, Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rpc } from "../api/client.ts";
import { botAvatar } from "../bots/avatar.ts";

type GroupBot = Result<"groupChoices">["bots"][number];

function groupBot(bot: { id: string; name: string; color: string }): GroupBot {
  return { id: bot.id, name: bot.name, avatar: botAvatar(bot.id, bot.color), canOpenChat: true };
}

const pickable = (bots: readonly ListedBot[]) => bots.filter((bot) => !bot.archivedAt);

function sameMembers(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id) => right.includes(id));
}

export const groupSources: Pick<
  Sources,
  "groupChoices" | "groupSettings" | "createGroup" | "saveGroup" | "deleteGroup"
> = {
  groupChoices: async ([_opening], store) => ({
    id: "",
    name: "",
    members: [],
    bots: pickable(await rpc(store, "bots/list", {})).map(groupBot),
    min: GROUP_MEMBER_MIN,
    max: GROUP_MEMBER_MAX,
  }),

  groupSettings: async ([groupId], store) => {
    const [groups, bots] = await Promise.all([
      rpc(store, "groups/list", {}),
      rpc(store, "bots/list", {}),
    ]);
    const group = groups.find((row) => row.id === groupId);
    if (!group) throw new Refusal("Group not found");
    const listed = pickable(bots);
    // A member the bot list leaves out (archived since) stays listed, so it can be taken out.
    const absent = group.members.filter((member) => !listed.some((bot) => bot.id === member.botId));
    return {
      id: group.id,
      name: group.name,
      members: group.members.map((member) => member.botId),
      bots: [
        ...listed.map(groupBot),
        ...absent.map((member) => ({
          ...groupBot({ ...member, id: member.botId }),
          canOpenChat: false,
        })),
      ],
      min: GROUP_MEMBER_MIN,
      max: GROUP_MEMBER_MAX,
    };
  },

  // A group left unnamed is named for its bots, as the other clients name it.
  createGroup: async ([name, botIds, botNames], store) => {
    let id = "";
    const result = await reply(async () => {
      const group = await rpc(store, "groups/create", {
        name: name.trim() || defaultGroupName(botNames),
        botIds,
      });
      id = group.id;
    });
    return { ...result, id };
  },

  // `was` is the members this person started from, so the server refuses a change made elsewhere since.
  saveGroup: ([groupId, name, botIds, wasName, was], store) =>
    reply(async () => {
      const renamed = name.trim() !== wasName;
      const regrouped = !sameMembers(botIds, was);
      if (!renamed && !regrouped) return;
      await rpc(store, "groups/update", {
        groupId,
        ...(renamed ? { name: name.trim() } : {}),
        ...(regrouped ? { botIds, expectedBotIds: was } : {}),
      });
    }),

  deleteGroup: ([groupId], store) =>
    reply(async () => {
      await rpc(store, "groups/remove", { groupId });
    }),
};
