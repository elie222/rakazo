import { t } from "@lingui/core/macro";
import type { SearchHit } from "@rakazo/contracts";
import { normalizeSpaceSearchQuery } from "@rakazo/core";
import { rpc } from "../api/api";

export type SearchScope = { kind?: SearchHit["kind"]; botId?: string; groupId?: string };

export async function querySpaceSearch(
  q: string,
  signal?: AbortSignal,
  scope: SearchScope = {},
): Promise<SearchHit[]> {
  const query = normalizeSpaceSearchQuery(q);
  if (!query) return [];
  const result = await rpc("search/query", { q: query, ...scope }, { signal });
  // A server from before scopes ignores them and answers with its first hits from everywhere.
  if (
    (scope.botId || scope.groupId) &&
    result.hits.some((hit) => hit.botId !== scope.botId || hit.groupId !== scope.groupId)
  )
    throw new Error(t`Update your server to find text in a chat.`);
  return result.hits.filter((hit) => !scope.kind || hit.kind === scope.kind);
}
