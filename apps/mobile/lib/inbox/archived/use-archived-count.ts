import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import {
  archivedChatCounts,
  loadArchivedChatsBySpace,
  onArchivedChatsChanged,
} from "./archived-chats";

/** Archive count for the current inbox, refreshed when its visible Spaces change. */
export function useArchivedCount(
  spaceId: string | undefined,
  hasSession: boolean,
  spaces: readonly { id: string }[] = [],
  organizationId?: string,
) {
  const scope =
    spaceId && JSON.stringify([spaceId, organizationId, ...spaces.map((space) => space.id)]);
  const [archived, setArchived] = useState({ scope: "", count: 0 });
  // All spaces’ archived chats; a list that fails to load keeps its last count.
  const archivedCounts = useRef(new Map<string, ReturnType<typeof archivedChatCounts>>());
  const archivedRequestId = useRef(0);
  // Another space's count never shows while this space's is loading.
  const archivedCount = archived.scope === scope ? archived.count : 0;
  const loadArchivedCount = useCallback(async () => {
    if (!scope) return;
    const requestId = ++archivedRequestId.current;
    const { spaces } = await loadArchivedChatsBySpace(undefined, organizationId);
    if (!spaces || requestId !== archivedRequestId.current) return;
    const counts = new Map<string, ReturnType<typeof archivedChatCounts>>();
    let count = 0;
    for (const list of spaces) {
      const previous = archivedCounts.current.get(list.spaceId) ?? { bots: 0, groups: 0 };
      const next = archivedChatCounts(previous, list);
      counts.set(list.spaceId, next);
      count += next.bots + next.groups;
    }
    archivedCounts.current = counts;
    setArchived({ scope, count });
  }, [scope, organizationId]);
  useFocusEffect(
    useCallback(() => {
      if (!hasSession) return;
      void loadArchivedCount();
      return onArchivedChatsChanged(() => void loadArchivedCount());
    }, [hasSession, loadArchivedCount]),
  );
  return archivedCount;
}
