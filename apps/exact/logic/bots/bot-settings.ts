import type { Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";

export const botSettingsSources: Pick<
  Sources,
  "botSettings" | "saveBot" | "archiveBot" | "deleteBot"
> = {
  botSettings: async ([botId], store) => {
    const bot = await rpc(store, "bots/get", { botId });
    return { id: bot.id, name: bot.name, instructions: bot.instructions };
  },

  // `was` is the instructions this person started from, so the server refuses to overwrite
  // an edit made elsewhere since.
  saveBot: ([botId, name, instructions, was], store) =>
    reply(async () => {
      await rpc(store, "bots/update", {
        botId,
        name: name.trim(),
        ...(instructions.trim() === was.trim()
          ? {}
          : { instructions: instructions.trim(), expectedInstructions: was }),
      });
    }),

  archiveBot: ([botId], store) =>
    reply(async () => {
      await rpc(store, "bots/archive", { botId });
    }),

  deleteBot: ([botId, deleteMemories], store) =>
    reply(async () => {
      await rpc(store, "bots/remove", { botId, deleteMemories });
    }),
};
