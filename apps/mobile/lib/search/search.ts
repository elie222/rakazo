import type { SearchHit } from "@rakazo/contracts";
import { normalizeSpaceSearchQuery } from "@rakazo/core";
import { rpc } from "../api/api";

export async function querySpaceSearch(q: string, signal?: AbortSignal): Promise<SearchHit[]> {
  const query = normalizeSpaceSearchQuery(q);
  if (!query) return [];
  const result = await rpc("search/query", { q: query }, { signal });
  return result.hits;
}
