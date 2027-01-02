import type { QueryFunction, QueryKey } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import { useFocusEffect } from "expo-router";
import { useCallback } from "react";
import { useAppForeground } from "../platform/app-foreground";
import { queryClient } from "./query";

/**
 * A read for a screen: it paints what was last seen, and reads again each time the screen gains
 * focus and each time the app comes back to the foreground with the screen open. A form whose
 * draft a new read would replace passes `onForeground: false` and reads again on focus only.
 * A read keyed by an immutable version can pass `onFocus: false` when another read checks freshness.
 */
export function useScreenQuery<T>(
  read: {
    queryKey: QueryKey;
    queryFn: QueryFunction<T>;
    gcTime?: number;
    meta?: Record<string, unknown>;
  },
  { enabled = true, onFocus = true, onForeground = true, focusStaleTime = 0 } = {},
) {
  const query = useQuery({ ...read, enabled }, queryClient);
  useScreenRefetch(read.queryKey, query.refetch, {
    enabled,
    onFocus,
    onForeground,
    focusStaleTime,
  });
  return query;
}

/** The re-reading half of `useScreenQuery`, for a screen whose read is not a plain query. */
export function useScreenRefetch(
  queryKey: QueryKey,
  refetch: (options: { cancelRefetch: boolean }) => unknown,
  { enabled = true, onFocus = true, onForeground = true, focusStaleTime = 0 } = {},
) {
  const foreground = useAppForeground();
  const awake = onForeground ? foreground : true;
  const keyHash = JSON.stringify(queryKey);
  useFocusEffect(
    useCallback(() => {
      if (!enabled || !onFocus || !awake) return;
      if (focusStaleTime > 0) {
        const state = queryClient.getQueryState(queryKey);
        if (
          state?.data !== undefined &&
          !state.isInvalidated &&
          Date.now() - state.dataUpdatedAt < focusStaleTime
        ) {
          return;
        }
      }
      // A read already in flight, such as the one opening the screen starts, is joined.
      void refetch({ cancelRefetch: false });
      // keyHash tracks queryKey by value so inline queryKey arrays stay stable.
      // biome-ignore lint/correctness/useExhaustiveDependencies: keyHash tracks queryKey
    }, [enabled, onFocus, awake, refetch, focusStaleTime, keyHash]),
  );
}
