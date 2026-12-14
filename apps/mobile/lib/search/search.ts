import type { SearchHit } from "@autobots/contracts";
import { normalizeSpaceSearchQuery } from "@autobots/core";
import { rpc } from "../api/api";

export async function querySpaceSearch(q: string, signal?: AbortSignal): Promise<SearchHit[]> {
  const query = normalizeSpaceSearchQuery(q);
  if (!query) return [];
  const result = await rpc("search/query", { q: query }, { signal });
  return result.hits;
}
