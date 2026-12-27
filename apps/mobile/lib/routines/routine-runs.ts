import type { RoutineHistory, RoutineRun, RoutineRunCursor } from "@rakazo/contracts";
import { mergeRoutineRunPages, routineHistoryPage } from "@rakazo/core";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useFocusEffect, useIsFocused } from "expo-router";
import { useCallback } from "react";
import { useSpaceChanges } from "../api/roster-signals";
import { queryClient, rpcQuery } from "../query/query";

/** A routine's runs, newest first, a page at a time; read on focus and whenever runs change. */
export function useRoutineRuns(routineId: string) {
  const query = useInfiniteQuery(
    {
      queryKey: rpcQuery("routines/history", { routineId }).queryKey,
      queryFn: (context) =>
        rpcQuery("routines/history", routineHistoryPage(routineId, context.pageParam)).queryFn(
          context as never,
        ) as Promise<RoutineHistory>,
      initialPageParam: null as RoutineRunCursor | null,
      getNextPageParam: (page: RoutineHistory) => page.nextCursor,
      enabled: false,
    },
    queryClient,
  );
  const { refetch } = query;
  useFocusEffect(
    useCallback(() => {
      if (routineId) void refetch();
    }, [routineId, refetch]),
  );
  const enabled = useIsFocused() && Boolean(routineId);
  useSpaceChanges("runs", refetch, enabled);
  useSpaceChanges("routines", refetch, enabled, { onForeground: false });
  useSpaceChanges("vault", refetch, enabled, { onForeground: false });
  const script = query.data?.pages[0]?.script;
  // After a failed refresh the script may be one the server now withholds.
  const refreshFailed = query.isRefetchError && !query.isFetching;
  return {
    runs: query.data ? mergeRoutineRunPages(query.data.pages) : null,
    script: refreshFailed ? undefined : script,
    scriptFailed: query.isLoadingError || (refreshFailed && Boolean(script)),
    failed: query.isError,
    hasOlder: query.hasNextPage,
    loadingOlder: query.isFetchingNextPage,
    loadOlder: () => void query.fetchNextPage(),
    retry: () => void refetch(),
  };
}

/** Where a run's reply lives, opened at that message; null when it finished silently. */
export function routineRunDestination(run: RoutineRun, botName: string | undefined) {
  if (!run.messageId) return null;
  return run.groupId
    ? {
        pathname: "/group-thread" as const,
        params: { groupId: run.groupId, messageId: run.messageId },
      }
    : {
        pathname: "/thread" as const,
        params: {
          botId: run.botId,
          messageId: run.messageId,
          ...(botName ? { name: botName } : {}),
        },
      };
}
