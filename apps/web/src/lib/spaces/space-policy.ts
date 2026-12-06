import { memberLimits } from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import { useSpaceQueries } from "../query/query";

/** What the bound Space's policy keeps this member from doing. */
export function useMemberLimits() {
  const queries = useSpaceQueries();
  return memberLimits(useQuery(queries.spacePolicy.get.queryOptions()).data);
}
