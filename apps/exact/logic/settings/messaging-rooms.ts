import type { AutomatedSenderPolicies, AutomatedSenderPolicyMode } from "@rakazo/contracts";
import { ExternalConversationPolicySchema } from "@rakazo/contracts";
import { messagingProviderName } from "@rakazo/core/messaging-providers";
import {
  AUTOMATED_SENDER_MODES,
  ambientValue,
  DEFAULT_ROLLUP_HOURS,
  listenMode,
  roomAutomatedSenders,
  senderPolicy,
  withRollupHours,
  withSenderMode,
} from "@rakazo/core/room-settings";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { Refusal, reply, rpc } from "../api/client.ts";

/** Team-chat rooms in every Space the person belongs to, as the other clients list them. */
async function rooms(store: Store, spaceId: string) {
  const { spaces } = await rpc(store, "spaces/list", {}, { space: spaceId || undefined });
  return spaces.flatMap((space) => space.externalConversations ?? []);
}

export const messagingRoomSources: Pick<
  Sources,
  "messagingRooms" | "messagingRoom" | "saveMessagingRoom"
> = {
  messagingRooms: async ([spaceId], store): Promise<Result<"messagingRooms">> =>
    (await rooms(store, spaceId)).map((room) => ({
      id: room.id,
      spaceId: room.spaceId,
      title: room.displayName || "External conversation",
      detail: messagingProviderName(room.provider),
    })),

  messagingRoom: async ([spaceId, id], store): Promise<Result<"messagingRoom">> => {
    const room = (await rooms(store, spaceId)).find((candidate) => candidate.id === id);
    if (!room) throw new Refusal("This conversation is gone.");
    const bots = await rpc(store, "bots/list", {}, { space: room.spaceId });
    const bot = bots.find((candidate) => candidate.id === room.botId);
    const policies = room.automatedSenderPolicies;
    const mode = listenMode(room.teamChatAmbientEnabled);
    const rules = room.teamChatRules ?? "";
    const senders = roomAutomatedSenders(policies, room.automatedSenders).map((sender) => {
      const policy = senderPolicy(policies, sender);
      const hours = String(policy.rollupHours ?? DEFAULT_ROLLUP_HOURS);
      return {
        id: sender.id,
        name: sender.name,
        mode: policy.mode,
        hours,
        savedHours: hours,
        hasPolicy: Object.hasOwn(policies, sender.id),
      };
    });
    return {
      loaded: true,
      id: room.id,
      spaceId: room.spaceId,
      title: room.displayName || "External conversation",
      people: room.participantNames.join(", "),
      mode,
      sameAs: `Same as ${bot?.name ?? "the bot"}`,
      rules,
      botRules: bot?.teamChatRules ?? "",
      senders,
      version: JSON.stringify({
        teamChatAmbientEnabled: room.teamChatAmbientEnabled,
        teamChatRules: room.teamChatRules,
        automatedSenderPolicies: policies,
      }),
      senderList: JSON.stringify(senders.map(({ id, name }) => [id, name])),
    };
  },

  saveMessagingRoom: (
    [spaceId, id, mode, rules, senderIds, senderNames, senderModes, senderHours, originalPolicy],
    store,
  ) =>
    reply(async () => {
      let policies: AutomatedSenderPolicies = {};
      senderIds.forEach((senderId, index) => {
        const sender = { id: senderId, name: senderNames[index] ?? "" };
        const senderMode = senderModes[index] as AutomatedSenderPolicyMode;
        if (!AUTOMATED_SENDER_MODES.includes(senderMode)) return;
        policies =
          senderMode === "rollup"
            ? withRollupHours(policies, sender, Number(senderHours[index]))
            : withSenderMode(policies, sender, senderMode);
      });
      await rpc(
        store,
        "externalConversations/updatePolicy",
        {
          externalConversationId: id,
          teamChatAmbientEnabled: ambientValue(
            mode === "listen" || mode === "mentions" ? mode : "inherit",
          ),
          // An emptied field follows the bot again.
          teamChatRules: rules === "" ? null : rules,
          automatedSenderPolicies: policies,
          previousPolicy: ExternalConversationPolicySchema.parse(JSON.parse(originalPolicy)),
        },
        { space: spaceId },
      );
    }),
};
