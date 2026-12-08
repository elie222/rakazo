import type { ReadBoundary, ThreadItem } from "@rakazo/core";
import {
  HIDDEN_UNREAD_JUMP_PILL,
  resolveUnreadJumpPill,
  unreadDividerMessageId,
  voiceChatHoldsMessage,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FlatListProps, ListViewToken } from "react-native";
import type { MobileMessage } from "../api/mobile-types";

export type ThreadViewabilityConfig = NonNullable<
  FlatListProps<ThreadItem<MobileMessage>>["viewabilityConfig"]
>;

export function threadItemKey(item: ThreadItem<MobileMessage>): string {
  return item.kind === "voiceChat" ? item.key : item.message.id;
}

function threadItemHoldsMessage(
  item: ThreadItem<MobileMessage>,
  messageId: string | null,
): boolean {
  if (!messageId) return false;
  return item.kind === "voiceChat"
    ? voiceChatHoldsMessage(item, messageId)
    : item.message.id === messageId;
}

type ViewabilitySnapshot = { signature: string | null; keys: ReadonlySet<string> };

/**
 * Resolves the top "jump to new messages" pill for the open visit, tracks whether the unread
 * divider item has entered the live FlatList viewport (dismissing once seen), and dispatches
 * in-page scroll or cross-page window jumps when tapped.
 */
export function useUnreadJump({
  readBoundary,
  visit,
  threadKey,
  userId,
  visibleMessages,
  liveItems,
  olderCursor,
  showingSaved,
  viewingJumpedWindow,
  dismissed,
  onDismiss,
  botId,
  groupId,
  scrollToLiveIndex,
  applyMessageJump,
}: {
  readBoundary: ReadBoundary | null;
  visit: number;
  threadKey: string | undefined;
  userId: string;
  visibleMessages: readonly MobileMessage[];
  liveItems: readonly ThreadItem<MobileMessage>[];
  olderCursor: number | null;
  showingSaved: boolean;
  viewingJumpedWindow: boolean;
  dismissed: boolean;
  onDismiss: () => void;
  botId?: string;
  groupId?: string;
  scrollToLiveIndex: (messageId: string, resolveIndex: () => number) => void;
  applyMessageJump: (target: {
    botId?: string;
    groupId?: string;
    messageId: string;
  }) => Promise<boolean>;
}) {
  const activeBoundary = readBoundary?.visit === visit ? readBoundary : null;
  const unreadDividerId = useMemo(
    () =>
      unreadDividerMessageId(
        visibleMessages,
        activeBoundary?.seq ?? null,
        olderCursor,
        userId,
        activeBoundary?.firstUnreadMessageId ?? null,
      ),
    [
      visibleMessages,
      activeBoundary?.seq,
      olderCursor,
      userId,
      activeBoundary?.firstUnreadMessageId,
    ],
  );
  const dividerItemKey = useMemo(() => {
    if (!unreadDividerId) return null;
    const item = liveItems.find((candidate) => threadItemHoldsMessage(candidate, unreadDividerId));
    return item ? threadItemKey(item) : null;
  }, [liveItems, unreadDividerId]);

  const topKey = liveItems[0] ? threadItemKey(liveItems[0]) : null;
  const listSignature = `${threadKey ?? ""}:${liveItems.length}:${topKey ?? ""}`;
  const viewabilityConfig = useRef<ThreadViewabilityConfig>({
    itemVisiblePercentThreshold: 1,
  }).current;
  // Initial viewport readiness resets only on mount, thread switch, or leaving showingSaved /
  // viewingJumpedWindow — never on off-screen liveItems count/topKey changes.
  const [viewportReady, setViewportReady] = useState(false);
  const viewabilityRef = useRef<ViewabilitySnapshot>({ signature: null, keys: new Set() });
  const liveItemsRef = useRef(liveItems);
  liveItemsRef.current = liveItems;
  const visitRef = useRef(visit);
  visitRef.current = visit;
  const crossPagePendingRef = useRef(false);
  const previousTransitionRef = useRef({ threadKey, showingSaved });
  const latest = {
    listSignature,
    showingSaved,
    viewingJumpedWindow,
    dividerItemKey,
    dismissed,
    onDismiss,
    viewportReady,
  };
  const latestRef = useRef(latest);
  latestRef.current = latest;

  useLayoutEffect(() => {
    crossPagePendingRef.current = false;
  }, [threadKey, visit]);

  useLayoutEffect(() => {
    const previous = previousTransitionRef.current;
    previousTransitionRef.current = { threadKey, showingSaved };
    if (previous.threadKey !== threadKey || viewingJumpedWindow) {
      setViewportReady(false);
      viewabilityRef.current = { signature: null, keys: new Set() };
      return;
    }
    if (previous.showingSaved && !showingSaved) {
      setViewportReady(viewabilityRef.current.signature === listSignature);
    }
  }, [threadKey, showingSaved, viewingJumpedWindow, listSignature]);

  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: ListViewToken[] }) => {
    const nextKeys = new Set<string>();
    for (const token of viewableItems) {
      if (!token.isViewable) continue;
      const key =
        typeof token.key === "string" && token.key
          ? token.key
          : token.item
            ? threadItemKey(token.item as ThreadItem<MobileMessage>)
            : null;
      if (key) nextKeys.add(key);
    }
    const current = latestRef.current;
    const snapshot: ViewabilitySnapshot = { signature: current.listSignature, keys: nextKeys };
    viewabilityRef.current = snapshot;
    if (current.showingSaved || current.viewingJumpedWindow) return;
    if (!current.viewportReady) setViewportReady(true);
    if (
      !current.dismissed &&
      current.dividerItemKey !== null &&
      nextKeys.has(current.dividerItemKey)
    ) {
      current.onDismiss();
    }
  }).current;

  const dividerVisibleInViewport =
    !showingSaved &&
    !viewingJumpedWindow &&
    dividerItemKey !== null &&
    viewabilityRef.current.signature === listSignature &&
    viewabilityRef.current.keys.has(dividerItemKey);

  useEffect(() => {
    if (!dismissed && dividerVisibleInViewport) onDismiss();
  }, [dismissed, dividerVisibleInViewport, onDismiss, visit]);

  const pill = useMemo(() => {
    if (showingSaved) return HIDDEN_UNREAD_JUMP_PILL;
    const resolved = resolveUnreadJumpPill({
      readBoundary: activeBoundary,
      visibleMessages,
      olderCursor,
      dividerVisibleInViewport,
      viewingJumpedWindow,
      dismissed,
      meId: userId,
    });
    return resolved.visible && resolved.mode === "in-page" && !viewportReady
      ? HIDDEN_UNREAD_JUMP_PILL
      : resolved;
  }, [
    showingSaved,
    viewportReady,
    activeBoundary,
    visibleMessages,
    olderCursor,
    dividerVisibleInViewport,
    viewingJumpedWindow,
    dismissed,
    userId,
  ]);

  const onPress = useCallback(() => {
    if (!pill.visible || !pill.targetMessageId) return;
    const targetId = pill.targetMessageId;
    if (pill.mode === "in-page") {
      onDismiss();
      const resolveIndex = () =>
        liveItemsRef.current.findIndex((item) => threadItemHoldsMessage(item, targetId));
      if (resolveIndex() !== -1) scrollToLiveIndex(targetId, resolveIndex);
      return;
    }
    if (crossPagePendingRef.current) return;
    crossPagePendingRef.current = true;
    const targetVisit = visitRef.current;
    void bestEffort(
      "jump to unread message",
      applyMessageJump({ ...(groupId ? { groupId } : { botId }), messageId: targetId })
        .then((landed) => {
          if (landed && visitRef.current === targetVisit) latestRef.current.onDismiss();
        })
        .finally(() => {
          if (visitRef.current === targetVisit) crossPagePendingRef.current = false;
        }),
    );
  }, [applyMessageJump, botId, groupId, onDismiss, pill, scrollToLiveIndex]);

  return { pill, viewabilityConfig, onViewableItemsChanged, onPress };
}
