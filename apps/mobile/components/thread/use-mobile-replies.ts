import { useReplyChain } from "@rakazo/chat-ui/hooks";
import type { RpcInput } from "@rakazo/contracts";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { MobileMessage } from "../../lib/api/mobile-types";
import { queryClient, rpcQuery } from "../../lib/query/query";

export function useMobileReplies(input: RpcInput<"threads/replies">, messages?: MobileMessage[]) {
  const query = useInfiniteQuery(
    {
      queryKey: rpcQuery("threads/replies", input).queryKey,
      queryFn: (ctx) =>
        rpcQuery("threads/replies", { ...input, before: ctx.pageParam }).queryFn({
          client: ctx.client,
          queryKey: ctx.queryKey,
          signal: ctx.signal,
          meta: ctx.meta,
        }),
      initialPageParam: undefined as number | undefined,
      getNextPageParam: (page) => page.nextCursor,
      enabled: Boolean(input.messageId),
      staleTime: 0,
      gcTime: 0,
    },
    queryClient,
  );
  return useReplyChain(input.messageId, messages, query);
}
