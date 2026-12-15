import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import {
  archivedChatCounts,
  loadAllArchivedChats as loadArchivedChats,
  onArchivedChatsChanged,
} from "./archived-chats";

/** Archive count for the current inbox, refreshed when its visible Spaces change. */
export function useArchivedCount(
  spaceId: string | undefined,
  hasSession: boolean,
  spaces: readonly { id: string }[] = [],
) {
  const scope = spaceId && JSON.stringify([spaceId, ...spaces.map((space) => space.id)]);
  const [archived, setArchived] = useState({ scope: "", count: 0 });
  // All spaces’ archived chats; a list that fails to load keeps its last count.
  const archivedCounts = useRef({ scope: "", bots: 0, groups: 0 });
  const archivedRequestId = useRef(0);
  // Another space's count never shows while this space's is loading.
  const archivedCount = archived.scope === scope ? archived.count : 0;
  const loadArchivedCount = useCallback(async () => {
    if (!scope) return;
    const requestId = ++archivedRequestId.current;
    const loaded = await loadArchivedChats();
    if (requestId !== archivedRequestId.current) return;
    const previous =
      archivedCounts.current.scope === scope ? archivedCounts.current : { bots: 0, groups: 0 };
    archivedCounts.current = { scope, ...archivedChatCounts(previous, loaded) };
    setArchived({
      scope,
      count: archivedCounts.current.bots + archivedCounts.current.groups,
    });
  }, [scope]);
  useFocusEffect(
    useCallback(() => {
      if (!hasSession) return;
      void loadArchivedCount();
      return onArchivedChatsChanged(() => void loadArchivedCount());
    }, [hasSession, loadArchivedCount]),
  );
  return archivedCount;
}
