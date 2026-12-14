import { newBotLook } from "@rakazo/core/avatar-art";
import type { Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";
import { keptProfile } from "../auth/session.ts";
import { accountScope, sameSession } from "../settings/account-identity.ts";
import { botAvatar } from "./avatar.ts";

export const newBotSources: Pick<Sources, "newBotLook" | "newBotPortrait" | "createBot"> = {
  newBotLook: ([_opening], store) => {
    const { id, color } = newBotLook();
    return { id, color, avatar: botAvatar(id, color, keptProfile(store).botAvatarSet) };
  },

  newBotPortrait: async ([id, color], store) => {
    const me = await rpc(store, "me", {}, { space: null });
    return botAvatar(id, color, me.botAvatarSet ?? undefined);
  },

  createBot: async ([name, reserved, color, spaceId], store) => {
    let id = "";
    let current = true;
    const result = await reply(async () => {
      const account = accountScope(store);
      try {
        const bot = await rpc(
          store,
          "bots/create",
          { name: name.trim(), id: reserved, color },
          { ...account, space: spaceId },
        );
        id = bot.id;
      } finally {
        current = sameSession(store, account);
      }
    });
    return current ? { ...result, id } : { error: "", id: "" };
  },
};
