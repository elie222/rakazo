import type { MailFolderView, RpcOutput } from "@rakazo/contracts";
import { uniquePages } from "@rakazo/core";
import { keepFirstPage } from "@rakazo/core/query";
import { hashKey, useInfiniteQuery } from "@tanstack/react-query";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect } from "react";
import { useAppForeground } from "../platform/app-foreground";
import { assertSpaceScope, queryClient, rpcQuery } from "../query/query";

type MailThreads = RpcOutput<"mail/threads">;

/** A folder's conversations, newest first, a page at a time; read on focus and on foreground. */
export function useMailThreads(
  { mailboxId, folder }: { mailboxId: string | null; folder: MailFolderView },
  { enabled }: { enabled: boolean },
) {
  const input = { ...(mailboxId ? { mailboxId } : {}), folder };
  const { queryKey } = rpcQuery("mail/threads", input);
  const query = useInfiniteQuery(
    {
      queryKey,
      queryFn: (context) => {
        // Pages are read one after another, so the Space can change between two of them.
        assertSpaceScope(context.queryKey);
        return rpcQuery("mail/threads", {
          ...input,
          ...(context.pageParam ? { cursor: context.pageParam } : {}),
        }).queryFn(context as never) as Promise<MailThreads>;
      },
      initialPageParam: null as string | null,
      getNextPageParam: (page: MailThreads) => page.nextCursor,
      enabled,
    },
    queryClient,
  );
  const { refetch } = query;
  const awake = useAppForeground();
  useFocusEffect(
    useCallback(() => {
      if (enabled && awake) void refetch({ cancelRefetch: false });
    }, [enabled, awake, refetch]),
  );
  const listKey = hashKey(queryKey);
  useEffect(() => () => void keepFirstPage(queryClient, listKey), [listKey]);
  return {
    queryKey,
    listKey,
    threads: query.data && uniquePages(query.data.pages.flatMap((page) => page.threads)),
    error: query.error,
    hasOlder: query.hasNextPage,
    olderFailed: query.isFetchNextPageError,
    loadingOlder: query.isFetchingNextPage,
    loadOlder: () => void query.fetchNextPage({ cancelRefetch: false }),
    retry: () => void refetch(),
  };
}
