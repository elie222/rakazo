import type { SpaceQueries } from "../../../lib/query/query";
import { queryClient } from "../../../lib/query/query";

/** A computer that is not running has no load to show. */
export function forgetComputerLoad(queries: SpaceQueries, botId: string): void {
  queryClient.setQueryData(queries.computer.load.queryKey({ input: { botId } }), null);
}
