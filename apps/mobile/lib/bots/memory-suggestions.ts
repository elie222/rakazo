import { isServerUnreachable } from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
import { queryClient, rpcQuery, useSave } from "../query/query";
import { useScreenQuery } from "../query/screen-query";

type Review = { suggestionId: string; decision: "approve" | "reject"; content?: string };

/** A bot's pending team learnings and their review: settled rows leave the list at once. */
export function useMemorySuggestions(botId: string) {
  const read = rpcQuery("memory/suggestions", { botId });
  const query = useScreenQuery(read, { onForeground: false });
  const review = useSave({
    save: async (input: Review, send) => {
      await send("memory/reviewSuggestion", input);
      await writeSaved(queryClient, read.queryKey, (list) =>
        list
          ? {
              ...list,
              suggestions: list.suggestions.filter((item) => item.id !== input.suggestionId),
            }
          : list,
      );
      if (input.decision === "approve")
        await queryClient.invalidateQueries({
          queryKey: rpcQuery("memory/list", { botId, scope: "bot" }).queryKey,
        });
    },
  });
  const readError =
    !query.data && query.error && !isServerUnreachable(query.error) ? query.error : null;
  return {
    canReview: query.data?.canReview ?? false,
    suggestions: query.data?.suggestions ?? [],
    failure: review.error ?? readError,
    pending: review.pending,
    review: (input: Review) => {
      if (!review.pending) review.run(input);
    },
  };
}
