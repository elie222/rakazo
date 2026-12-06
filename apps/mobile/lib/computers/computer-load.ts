import { queryClient } from "../query/query";

function cachedLoadBotId(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("botId" in value)) return undefined;
  return typeof value.botId === "string" ? value.botId : undefined;
}

/** Drop cached CPU and memory readings for a computer that is not running. */
export function forgetComputerLoad(botId: string): void {
  queryClient.setQueriesData(
    {
      predicate: ({ queryKey }) => {
        const index = queryKey.indexOf("computer/load");
        return index >= 0 && cachedLoadBotId(queryKey[index + 1]) === botId;
      },
    },
    null,
  );
}
