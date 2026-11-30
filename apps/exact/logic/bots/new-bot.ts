import { newBotLook } from "@rakazo/core/avatar-art";
import type { Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";
import { botAvatar } from "./avatar.ts";

export const newBotSources: Pick<Sources, "newBotLook" | "createBot"> = {
  newBotLook: ([_opening]) => {
    const { id, color } = newBotLook();
    return { id, color, avatar: botAvatar(id, color) };
  },

  createBot: async ([name, reserved, color], store) => {
    let id = "";
    const result = await reply(async () => {
      id = (await rpc(store, "bots/create", { name: name.trim(), id: reserved, color })).id;
    });
    return { ...result, id };
  },
};
