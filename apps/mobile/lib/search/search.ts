import type { SearchHit } from "@rakazo/contracts";
import { normalizeSpaceSearchQuery } from "@rakazo/core";
import { rpc } from "../api/api";

export type SearchQueryFilter = {
  kind?: SearchHit["kind"];
  botId?: string;
  groupId?: string;
};

export async function querySpaceSearch(
  q: string,
  signal?: AbortSignal,
  filter?: SearchQueryFilter,
): Promise<SearchHit[]> {
  const query = normalizeSpaceSearchQuery(q);
  if (!query) return [];
  const input: { q: string } & SearchQueryFilter = { q: query };
  if (filter?.kind) input.kind = filter.kind;
  if (filter?.botId) input.botId = filter.botId;
  if (filter?.groupId) input.groupId = filter.groupId;
  const result = await rpc("search/query", input, { signal });
  if (filter?.botId) {
    return result.hits.filter((hit) => hit.kind === "message" && hit.botId === filter.botId);
  }
  if (filter?.groupId) {
    return result.hits.filter((hit) => hit.kind === "message" && hit.groupId === filter.groupId);
  }
  if (filter?.kind) {
    return result.hits.filter((hit) => hit.kind === filter.kind);
  }
  return result.hits;
}
