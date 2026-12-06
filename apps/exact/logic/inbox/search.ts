import type { SearchHit } from "@rakazo/contracts";
import {
  dedupeSearchHits,
  normalizeSpaceSearchQuery,
  searchHitListKey,
  searchHitRowPreview,
} from "@rakazo/core/search";
import type { Result, Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";

type Hit = Result<"spaceSearch">["hits"][number];

function kindLabel(hit: SearchHit): string {
  switch (hit.kind) {
    case "conversation":
      return hit.groupId ? "Group" : "Bot";
    case "message":
      return "Message";
    case "file":
      return "File";
    case "link":
      return "Link";
    case "routine":
      return "Routine";
  }
}

function searchRow(hit: SearchHit): Hit {
  return {
    key: searchHitListKey(hit),
    kind: hit.kind,
    label: kindLabel(hit),
    title: hit.title,
    preview: searchHitRowPreview(hit),
    chatKind: hit.groupId ? "group" : "bot",
    chatId: hit.groupId ?? hit.botId ?? "",
    spaceId: "",
    // A conversation result is the chat itself, which opens at its newest message.
    messageId: hit.kind === "conversation" ? "" : (hit.messageId ?? ""),
    routineId: hit.routineId ?? "",
  };
}

export const searchSources: Pick<Sources, "spaceSearch"> = {
  spaceSearch: async ([space, query, _attempt], store) => {
    const q = normalizeSpaceSearchQuery(query);
    if (!space || !q) return { query, hits: [], error: "" };
    let hits: Hit[] = [];
    const answer = await reply(async () => {
      const result = await rpc(store, "search/query", { q }, { space });
      hits = dedupeSearchHits(result.hits).map(searchRow);
    });
    return { query, hits, error: answer.error };
  },
};
