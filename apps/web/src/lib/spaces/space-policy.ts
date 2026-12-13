import { memberLimits } from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import { spaceQueries, useQueryUserId, useSpaceQueries } from "../query/query";

/** What a Space's policy keeps this member from doing: the bound Space's unless one is named. */
export function useMemberLimits(spaceId?: string | null) {
  const bound = useSpaceQueries();
  const userId = useQueryUserId();
  const queries = spaceId ? spaceQueries(userId, spaceId) : bound;
  return memberLimits(useQuery(queries.spacePolicy.get.queryOptions()).data);
}
