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

export type ListViewabilityConfig = NonNullable<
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
type VisitMessageIds = { visit: number; ids: ReadonlySet<string> };

const EMPTY_IDS: ReadonlySet<string> = new Set();

/**
 * Resolves the top "jump to new messages" pill for the open visit, tracks whether the unread
 * divider item has entered the live FlatList viewport (or was landed on directly by a pinned
 * jump), and dispatches in-page scroll or cross-page window jumps when tapped.
 */
export function useUnreadJump({
  readBoundary,
  rawFirstUnreadMessageId,
  visit,
  threadKey,
  userId,
  visibleMessages,
  liveItems,
  olderCursor,
  showingSaved,
  viewingJumpedWindow,
  highlightedMessageId,
  pinnedTargetMessageId = null,
  dismissed,
  onDismiss,
  botId,
  groupId,
  scrollToLiveIndex,
  applyMessageJump,
}: {
  readBoundary: ReadBoundary | null;
  rawFirstUnreadMessageId?: string | null;
  visit: number;
  threadKey: string | undefined;
  userId: string;
  visibleMessages: readonly MobileMessage[];
  liveItems: readonly ThreadItem<MobileMessage>[];
  olderCursor: number | null;
  showingSaved: boolean;
  viewingJumpedWindow: boolean;
  highlightedMessageId: string | null;
  pinnedTargetMessageId?: string | null;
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
        activeBoundary?.firstUnreadMessageId,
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
  const liveItemKeys = useMemo(() => new Set(liveItems.map(threadItemKey)), [liveItems]);
  const visibleMessageIds = useMemo(
    () => new Set(visibleMessages.map((message) => message.id)),
    [visibleMessages],
  );

  const topKey = liveItems[0] ? threadItemKey(liveItems[0]) : null;
  const listSignature = `${threadKey ?? ""}:${liveItems.length}:${topKey ?? ""}`;
  const viewabilityConfig = useRef<ListViewabilityConfig>({
    itemVisiblePercentThreshold: 1,
  }).current;
  // Initial viewport readiness resets only on mount, thread switch, or leaving showingSaved /
  // viewingJumpedWindow — never on off-screen liveItems count/topKey changes.
  const [viewportReady, setViewportReady] = useState(false);
  const [seenDividers, setSeenDividers] = useState<VisitMessageIds>(() => ({
    visit,
    ids: EMPTY_IDS,
  }));
  const [landedTargets, setLandedTargets] = useState<VisitMessageIds>(() => ({
    visit,
    ids: EMPTY_IDS,
  }));
  const viewabilityRef = useRef<ViewabilitySnapshot>({ signature: null, keys: new Set() });
  const pinnedRowBoundsRef = useRef<Map<string, { top: number; bottom: number }>>(new Map());
  const pinnedDividerBoundsRef = useRef<Map<string, { top: number; bottom: number }>>(new Map());
  const pinnedViewportRef = useRef<{ offset: number; height: number }>({ offset: 0, height: 0 });
  const liveItemsRef = useRef(liveItems);
  liveItemsRef.current = liveItems;
  const visitRef = useRef(visit);
  visitRef.current = visit;
  const crossPagePendingRef = useRef(false);
  const previousTransitionRef = useRef({ threadKey, showingSaved, viewingJumpedWindow });

  const latest = {
    visit,
    listSignature,
    showingSaved,
    viewingJumpedWindow,
    unreadDividerId,
    activeFirstUnreadId: activeBoundary?.firstUnreadMessageId,
    rawFirstUnreadId: rawFirstUnreadMessageId,
    dividerItemKey,
    liveItemKeys,
    dismissed,
    onDismiss,
    viewportReady,
  };
  const latestRef = useRef(latest);
  latestRef.current = latest;

  const recordSeenDivider = useCallback((targetVisit: number, messageId: string) => {
    const current = latestRef.current;
    const extraRawId =
      current.activeFirstUnreadId === messageId &&
      typeof current.rawFirstUnreadId === "string" &&
      current.rawFirstUnreadId !== messageId
        ? current.rawFirstUnreadId
        : null;
    setSeenDividers((previous) => {
      const hasMain = previous.visit === targetVisit && previous.ids.has(messageId);
      const hasRaw =
        !extraRawId || (previous.visit === targetVisit && previous.ids.has(extraRawId));
      if (hasMain && hasRaw) return previous;
      const next = previous.visit === targetVisit ? new Set(previous.ids) : new Set<string>();
      next.add(messageId);
      if (extraRawId) next.add(extraRawId);
      return { visit: targetVisit, ids: next };
    });
  }, []);

  const checkPinnedDividerVisible = useCallback(() => {
    const current = latestRef.current;
    if (
      !current.viewingJumpedWindow ||
      current.showingSaved ||
      current.dismissed ||
      current.unreadDividerId === null
    ) {
      return;
    }
    const { offset, height } = pinnedViewportRef.current;
    if (height <= 0) return;
    const bounds = pinnedDividerBoundsRef.current.get(current.unreadDividerId);
    if (!bounds) return;
    if (bounds.bottom > offset && bounds.top < offset + height) {
      recordSeenDivider(current.visit, current.unreadDividerId);
    }
  }, [recordSeenDivider]);

  const onPinnedRowLayout = useCallback(
    (messageId: string, y: number, height: number) => {
      if (!latestRef.current.viewingJumpedWindow) return;
      if (!Number.isFinite(y) || !Number.isFinite(height) || height <= 0) return;
      pinnedRowBoundsRef.current.set(messageId, { top: y, bottom: y + height });
      checkPinnedDividerVisible();
    },
    [checkPinnedDividerVisible],
  );

  const onPinnedDividerLayout = useCallback(
    (messageId: string, y: number, height: number) => {
      if (!latestRef.current.viewingJumpedWindow) return;
      if (!Number.isFinite(y) || !Number.isFinite(height) || height <= 0) return;
      pinnedDividerBoundsRef.current.set(messageId, { top: y, bottom: y + height });
      checkPinnedDividerVisible();
    },
    [checkPinnedDividerVisible],
  );

  const onPinnedViewportChange = useCallback(
    (offset: number, viewportHeight: number) => {
      if (!latestRef.current.viewingJumpedWindow) return;
      if (!Number.isFinite(offset) || !Number.isFinite(viewportHeight)) return;
      pinnedViewportRef.current = {
        offset,
        height: viewportHeight > 0 ? viewportHeight : pinnedViewportRef.current.height,
      };
      checkPinnedDividerVisible();
    },
    [checkPinnedDividerVisible],
  );

  useLayoutEffect(() => {
    crossPagePendingRef.current = false;
    pinnedRowBoundsRef.current.clear();
    pinnedDividerBoundsRef.current.clear();
    pinnedViewportRef.current = { offset: 0, height: 0 };
  }, [threadKey, visit]);

  useLayoutEffect(() => {
    const previous = previousTransitionRef.current;
    previousTransitionRef.current = { threadKey, showingSaved, viewingJumpedWindow };
    if (previous.threadKey !== threadKey || previous.viewingJumpedWindow !== viewingJumpedWindow) {
      setViewportReady(false);
      viewabilityRef.current = { signature: null, keys: new Set() };
      pinnedRowBoundsRef.current.clear();
      pinnedDividerBoundsRef.current.clear();
      pinnedViewportRef.current = { offset: 0, height: 0 };
      return;
    }
    if (viewingJumpedWindow) {
      setViewportReady(false);
      return;
    }
    if (previous.showingSaved && !showingSaved) {
      setViewportReady(viewabilityRef.current.signature === listSignature);
    }
  }, [threadKey, showingSaved, viewingJumpedWindow, listSignature]);

  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: ListViewToken[] }) => {
    const current = latestRef.current;
    const nextKeys = new Set<string>();
    let matchedDivider = false;
    for (const token of viewableItems) {
      if (!token.isViewable) continue;
      const item = token.item as ThreadItem<MobileMessage> | undefined;
      const key =
        typeof token.key === "string" && token.key ? token.key : item ? threadItemKey(item) : null;
      if (!key) continue;
      nextKeys.add(key);
      if (
        current.dividerItemKey !== null &&
        current.unreadDividerId !== null &&
        key === current.dividerItemKey &&
        (!item || threadItemHoldsMessage(item, current.unreadDividerId))
      ) {
        matchedDivider = true;
      }
    }
    if (nextKeys.size > 0) {
      let hasCurrentItem = false;
      for (const key of nextKeys) {
        if (current.liveItemKeys.has(key)) {
          hasCurrentItem = true;
          break;
        }
      }
      if (!hasCurrentItem) return;
    }
    const snapshot: ViewabilitySnapshot = { signature: current.listSignature, keys: nextKeys };
    viewabilityRef.current = snapshot;
    if (current.showingSaved) return;
    if (!current.viewingJumpedWindow && !current.viewportReady) setViewportReady(true);
    if (
      !current.dismissed &&
      matchedDivider &&
      current.dividerItemKey !== null &&
      current.unreadDividerId !== null &&
      current.liveItemKeys.has(current.dividerItemKey)
    ) {
      recordSeenDivider(current.visit, current.unreadDividerId);
    }
  }).current;

  const dividerVisibleInCurrentList =
    !showingSaved &&
    dividerItemKey !== null &&
    viewabilityRef.current.signature === listSignature &&
    viewabilityRef.current.keys.has(dividerItemKey);
  const dividerVisibleInViewport = !viewingJumpedWindow && dividerVisibleInCurrentList;

  // Record confirmed landed jump targets per visit so leaving a deep-linked window before
  // markRead settles still suppresses the pill if that target turns out to be the divider.
  const confirmedPinnedTarget =
    !showingSaved && pinnedTargetMessageId && visibleMessageIds.has(pinnedTargetMessageId)
      ? pinnedTargetMessageId
      : null;
  const confirmedHighlightedTarget =
    !showingSaved && highlightedMessageId && visibleMessageIds.has(highlightedMessageId)
      ? highlightedMessageId
      : null;

  useLayoutEffect(() => {
    if (showingSaved) return;
    const toRecord: string[] = [];
    if (confirmedPinnedTarget) toRecord.push(confirmedPinnedTarget);
    if (confirmedHighlightedTarget && confirmedHighlightedTarget !== confirmedPinnedTarget) {
      toRecord.push(confirmedHighlightedTarget);
    }
    if (
      typeof rawFirstUnreadMessageId === "string" &&
      activeBoundary?.firstUnreadMessageId &&
      toRecord.includes(activeBoundary.firstUnreadMessageId) &&
      !toRecord.includes(rawFirstUnreadMessageId)
    ) {
      toRecord.push(rawFirstUnreadMessageId);
    }
    if (toRecord.length === 0) return;
    setLandedTargets((previous) => {
      if (previous.visit === visit && toRecord.every((id) => previous.ids.has(id))) return previous;
      const next = previous.visit === visit ? new Set(previous.ids) : new Set<string>();
      for (const id of toRecord) next.add(id);
      return { visit, ids: next };
    });
  }, [
    showingSaved,
    visit,
    confirmedPinnedTarget,
    confirmedHighlightedTarget,
    activeBoundary?.firstUnreadMessageId,
    rawFirstUnreadMessageId,
  ]);

  useEffect(() => {
    if (!showingSaved && !dismissed && dividerVisibleInCurrentList && unreadDividerId !== null) {
      recordSeenDivider(visit, unreadDividerId);
    }
  }, [
    showingSaved,
    dismissed,
    dividerVisibleInCurrentList,
    unreadDividerId,
    recordSeenDivider,
    visit,
  ]);

  useEffect(() => {
    checkPinnedDividerVisible();
  }, [checkPinnedDividerVisible, unreadDividerId, viewingJumpedWindow, showingSaved, visit]);

  const seenIds = seenDividers.visit === visit ? seenDividers.ids : EMPTY_IDS;
  const landedIds = landedTargets.visit === visit ? landedTargets.ids : EMPTY_IDS;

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
    if (!resolved.visible || !resolved.targetMessageId) return resolved;
    const targetId = resolved.targetMessageId;
    if (
      seenIds.has(targetId) ||
      landedIds.has(targetId) ||
      confirmedPinnedTarget === targetId ||
      confirmedHighlightedTarget === targetId
    ) {
      return HIDDEN_UNREAD_JUMP_PILL;
    }
    return resolved.mode === "in-page" && !viewportReady ? HIDDEN_UNREAD_JUMP_PILL : resolved;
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
    seenIds,
    landedIds,
    confirmedPinnedTarget,
    confirmedHighlightedTarget,
  ]);

  const onPress = useCallback(() => {
    if (!pill.visible || !pill.targetMessageId) return;
    const targetId = pill.targetMessageId;
    if (pill.mode === "in-page") {
      const resolveIndex = () =>
        liveItemsRef.current.findIndex((item) => threadItemHoldsMessage(item, targetId));
      const index = resolveIndex();
      if (index === -1) return;
      onDismiss();
      scrollToLiveIndex(targetId, resolveIndex);
      return;
    }
    if (crossPagePendingRef.current) return;
    crossPagePendingRef.current = true;
    const targetVisit = visitRef.current;
    void bestEffort(
      "jump to unread message",
      applyMessageJump({ ...(groupId ? { groupId } : { botId }), messageId: targetId })
        .then((landed) => {
          if (landed === true && visitRef.current === targetVisit) latestRef.current.onDismiss();
        })
        .finally(() => {
          if (visitRef.current === targetVisit) crossPagePendingRef.current = false;
        }),
    );
  }, [applyMessageJump, botId, groupId, onDismiss, pill, scrollToLiveIndex]);

  return {
    pill,
    viewabilityConfig,
    onViewableItemsChanged,
    onPinnedRowLayout,
    onPinnedDividerLayout,
    onPinnedViewportChange,
    onPress,
  };
}
