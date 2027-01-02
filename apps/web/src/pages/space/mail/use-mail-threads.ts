import type { MailFolderView } from "@rakazo/contracts";
import { uniquePages } from "@rakazo/core";
import { keepFirstPage } from "@rakazo/core/query";
import { hashKey, useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useDeferredValue, useEffect, useState } from "react";
import { useSpaceQueries } from "../../../lib/query/query";

/** The conversations of a folder, label or search, newest first, a page at a time. */
export function useMailThreads(
  {
    mailboxId,
    folder,
    labelId,
    search,
  }: { mailboxId: string | null; folder: MailFolderView; labelId: string | null; search: string },
  { enabled }: { enabled: boolean },
) {
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const threadsSearch = useDeferredValue(search.trim());
  const threadsRead = queries.mail.threads.infiniteOptions({
    input: (cursor: string | null) => ({
      ...(mailboxId ? { mailboxId } : {}),
      folder,
      ...(labelId ? { labelId } : {}),
      ...(threadsSearch ? { search: threadsSearch } : {}),
      ...(cursor ? { cursor } : {}),
    }),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });
  const threadsQuery = useInfiniteQuery({
    ...threadsRead,
    enabled,
    // A search keeps showing this folder's last results until its own arrive.
    placeholderData: (previous, previousQuery) => {
      const input = (
        previousQuery?.queryKey[1] as
          | { input?: { mailboxId?: string; folder?: string; labelId?: string } }
          | undefined
      )?.input;
      return input?.mailboxId === (mailboxId ?? undefined) &&
        input?.folder === folder &&
        input?.labelId === (labelId ?? undefined)
        ? previous
        : undefined;
    },
  });

  // The list whose rows are on screen: while a search loads, still the one before it.
  const listKey = hashKey(threadsRead.queryKey);
  const [shownListKey, setShownListKey] = useState(listKey);
  if (shownListKey !== listKey && !threadsQuery.isPlaceholderData) setShownListKey(listKey);
  useEffect(() => () => void keepFirstPage(queryClient, shownListKey), [queryClient, shownListKey]);

  return {
    threadsQuery,
    threads: uniquePages(threadsQuery.data?.pages.flatMap((page) => page.threads) ?? []),
    shownListKey,
  };
}
