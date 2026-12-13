import { shownOpenWork } from "@rakazo/core/open-work-list";
import type { Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";

export const openWorkSources: Pick<Sources, "openWork" | "changeWork"> = {
  // What is still open leads; parked work waits behind Show more.
  openWork: async ([botId, all], store) => {
    const items = await rpc(store, "scratchpad/list", { botId });
    const shown = shownOpenWork(items, all);
    return {
      items: shown.map(({ id, title, notes, status }) => ({
        id,
        title,
        notes,
        parked: status === "parked",
      })),
      more: shown.length < items.length,
    };
  },

  // `kind` is "add" (with a title), "complete", "reopen" or "remove".
  changeWork: async ([botId, kind, itemId, title], store) => {
    const answer = await reply(async () => {
      if (kind === "add") await rpc(store, "scratchpad/create", { botId, title: title.trim() });
      else if (kind === "remove") await rpc(store, "scratchpad/remove", { itemId });
      else
        await rpc(store, "scratchpad/update", {
          itemId,
          status: kind === "complete" ? "done" : "open",
        });
    });
    return { ...answer, kind };
  },
};
