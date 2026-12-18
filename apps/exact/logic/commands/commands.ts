import { uniquePages } from "@rakazo/core/page-links";
import type { Sources } from "../../app.contract.d.ts";
import { rpc } from "../api/client.ts";

export const commandSources: Pick<Sources, "commandPages"> = {
  // The pages bots and groups built in the Space, newest first: titles holding `query` once one is typed.
  commandPages: async ([open, space, query], store) => {
    const needle = query.trim();
    if (!open || !space) return { query, items: [] };
    const listed = await rpc(store, "pages/list", needle ? { query: needle } : {}, { space });
    return {
      query,
      items: uniquePages(listed.items)
        .filter((page) => page.groupId || page.botId)
        .map((page) => ({ id: page.id, title: page.title, at: Date.parse(page.updatedAt) })),
    };
  },
};
