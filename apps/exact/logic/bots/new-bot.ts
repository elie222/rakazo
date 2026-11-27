import { newBotLook } from "@rakazo/core/avatar-art";
import type { Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";
import { botAvatar } from "./avatar.ts";

/**
 * The look the New bot screen previews. It is kept through a failed create, so a retry makes the
 * bot that was shown, and replaced once a bot takes it.
 */
let look: ReturnType<typeof newBotLook> | null = null;

function current(): ReturnType<typeof newBotLook> {
  look ??= newBotLook();
  return look;
}

export const newBotSources: Pick<Sources, "newBotLook" | "createBot"> = {
  newBotLook: ([_opening]) => {
    const { id, color } = current();
    return botAvatar(id, color);
  },

  createBot: async ([name], store) => {
    let id = "";
    const { id: reserved, color } = current();
    const result = await reply(async () => {
      id = (await rpc(store, "bots/create", { name: name.trim(), id: reserved, color })).id;
      look = null;
    });
    return { ...result, id };
  },
};
