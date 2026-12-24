import type {
  RoutineHistory,
  RoutineRun,
  RoutineRunCursor,
  RoutineSkippedEvents,
} from "@rakazo/contracts";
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
  useSpaceChanges("runs", refetch, useIsFocused() && Boolean(routineId));
  return {
    runs: query.data ? mergeRoutineRunPages(query.data.pages) : null,
    failed: query.isError,
    hasOlder: query.hasNextPage,
    loadingOlder: query.isFetchingNextPage,
    loadOlder: () => void query.fetchNextPage(),
    retry: () => void refetch(),
  };
}

/** The events a routine's description skipped, read as its runs are; none on an older server. */
export function useSkippedEvents(routineId: string) {
  const query = useInfiniteQuery(
    {
      queryKey: rpcQuery("routines/skippedEvents", { routineId }).queryKey,
      queryFn: (context) =>
        rpcQuery("routines/skippedEvents", {
          routineId,
          ...(context.pageParam ? { before: context.pageParam } : {}),
        }).queryFn(context as never) as Promise<RoutineSkippedEvents>,
      initialPageParam: null as RoutineRunCursor | null,
      getNextPageParam: (page: RoutineSkippedEvents) => page.nextCursor,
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
  useSpaceChanges("runs", refetch, useIsFocused() && Boolean(routineId));
  return {
    events: query.data?.pages.flatMap((page) => page.events) ?? [],
    // An older server has no such read and answers 404.
    failed: query.isError && (query.error as { status?: number }).status !== 404,
    retry: () => void refetch(),
    hasOlder: query.hasNextPage,
    loadingOlder: query.isFetchingNextPage,
    loadOlder: () => void query.fetchNextPage(),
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
