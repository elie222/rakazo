import { useLatestGate } from "@rakazo/chat-ui/hooks";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { currentSessionAccountGeneration } from "../../api/session";
import {
  archivedChatCounts,
  loadArchivedChatsBySpace,
  onArchivedChatsChanged,
} from "./archived-chats";

const ARCHIVED_COUNT_STALE_MS = 30_000;

/** Archive count for the current inbox, refreshed when its visible Spaces change. */
export function useArchivedCount(
  spaceId: string | undefined,
  hasSession: boolean,
  spaces: readonly { id: string }[] = [],
  organizationId?: string,
) {
  const account = currentSessionAccountGeneration();
  const scope =
    spaceId &&
    JSON.stringify([account, spaceId, organizationId, ...spaces.map((space) => space.id)]);
  const [archived, setArchived] = useState({ scope: "", count: 0 });
  // All spaces’ archived chats; a list that fails to load keeps its last count.
  const archivedCounts = useRef(new Map<string, ReturnType<typeof archivedChatCounts>>());
  const countsAccount = useRef(account);
  const lastFetched = useRef({ scope: "", at: 0 });
  const changedAt = useRef(0);
  const archivedRequest = useLatestGate(scope);
  // Another space's count never shows while this space's is loading.
  const archivedCount = archived.scope === scope ? archived.count : 0;
  const loadArchivedCount = useCallback(
    async (force = false) => {
      if (!scope) return;
      if (
        !force &&
        lastFetched.current.scope === scope &&
        lastFetched.current.at > changedAt.current &&
        Date.now() - lastFetched.current.at < ARCHIVED_COUNT_STALE_MS
      ) {
        return;
      }
      const isCurrent = archivedRequest.begin();
      const at = Date.now();
      const { spaces } = await loadArchivedChatsBySpace(undefined, organizationId);
      if (!spaces || !isCurrent()) return;
      if (account !== currentSessionAccountGeneration()) return;
      if (countsAccount.current !== account) {
        archivedCounts.current.clear();
        countsAccount.current = account;
      }
      // Only an unfiltered roster can tell us which Spaces have gone away.
      const counts = organizationId
        ? archivedCounts.current
        : new Map<string, ReturnType<typeof archivedChatCounts>>();
      let count = 0;
      for (const list of spaces) {
        const previous = archivedCounts.current.get(list.spaceId) ?? { bots: 0, groups: 0 };
        const next = archivedChatCounts(previous, list);
        counts.set(list.spaceId, next);
        count += next.bots + next.groups;
      }
      archivedCounts.current = counts;
      lastFetched.current = { scope, at };
      setArchived({ scope, count });
    },
    [scope, organizationId, account],
  );
  // Most changes are made on a screen that covers the inbox: it counts again when it is back.
  useEffect(
    () =>
      onArchivedChatsChanged(() => {
        changedAt.current = Date.now();
      }),
    [],
  );
  useFocusEffect(
    useCallback(() => {
      if (!hasSession) return;
      void loadArchivedCount();
      return onArchivedChatsChanged(() => void loadArchivedCount(true));
    }, [hasSession, loadArchivedCount]),
  );
  return archivedCount;
}
