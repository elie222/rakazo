import type { ThreadItem, UnreadJumpTarget } from "@rakazo/core";
import { threadWindowMessages } from "@rakazo/core";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FlatListProps, ListRenderItem } from "react-native";
import { ActivityIndicator, FlatList, Platform, ScrollView, StyleSheet, View } from "react-native";
import type { MobileMessage } from "../../lib/api/mobile-types";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { ThreadColumnPadding } from "../../lib/thread/scroll/thread-edges";
import type { ThreadListScroll } from "../../lib/thread/scroll/thread-list-scroll";
import {
  ThreadMediaViewportContext,
  ThreadMediaViewportIdleCheck,
  threadMediaViewport,
} from "../../lib/thread/scroll/thread-media-viewport";
import type { InvertedCellLayout } from "../../lib/thread/scroll/unread-pill-visibility";
import {
  evaluateInvertedUnreadVisibility,
  findUnreadItemIndex,
} from "../../lib/thread/scroll/unread-pill-visibility";
import type { useThreadPaging } from "../../lib/thread/thread-paging";
import { JumpToLatestButton } from "./thread-list-controls";
import { ThreadScrollSurface } from "./thread-scroll-surface";
import { ThreadUnreadJumpPill } from "./thread-unread-pill";

type CellRendererProps = ComponentProps<
  NonNullable<FlatListProps<ThreadItem<MobileMessage>>["CellRendererComponent"]>
> & {
  onFocusCapture?: ComponentProps<typeof View>["onFocusCapture"];
};

const styles = StyleSheet.create({
  // Full screen width. Column padding stays on the content so the indicator
  // is drawn on the screen edge rather than inside the column.
  list: { flex: 1 },
});
const messageListPosition = { minIndexForVisible: 0 };
const liveMessageListPosition = { ...messageListPosition, autoscrollToTopThreshold: 80 };
function threadItemKey(item: ThreadItem<MobileMessage>) {
  return item.kind === "voiceChat" ? item.key : item.message.id;
}

function itemBlockLists(item: ThreadItem<MobileMessage>): readonly MobileMessage["blocks"][] {
  return item.kind === "voiceChat" ? item.messages.map((m) => m.blocks) : [item.message.blocks];
}

function sameBlockLists(
  a: readonly MobileMessage["blocks"][] | undefined,
  b: readonly MobileMessage["blocks"][],
) {
  return (
    a !== undefined && a.length === b.length && a.every((blocks, index) => blocks === b[index])
  );
}

/**
 * The chat's messages: the inverted live list, or the pinned page a search jump opened, with the
 * jump to latest button over either.
 */
export function ThreadMessageList({
  scroll,
  pinnedListHandlers,
  threadKey,
  headerClearance,
  bottomInset,
  columnPadding,
  visibleMessages,
  liveItems,
  renderItem,
  renderMessageRow,
  loadEarlierControl,
  failedSendBubbles,
  errorNotice,
  workingFooter,
  loadingNewer,
  showLatest,
  unreadJump,
}: {
  scroll: ThreadListScroll;
  pinnedListHandlers: ReturnType<typeof useThreadPaging>["pinnedListHandlers"];
  threadKey: string | undefined;
  headerClearance: { padding: number; minHeight: number };
  /** Space under the list that the composer does not cover. */
  bottomInset: number;
  /** Message inset. Applied to the content, never the scroll view frame. */
  columnPadding: ThreadColumnPadding;
  visibleMessages: MobileMessage[];
  liveItems: ThreadItem<MobileMessage>[];
  renderItem: ListRenderItem<ThreadItem<MobileMessage>>;
  renderMessageRow: (
    message: MobileMessage,
    options?: { enableJump?: boolean; index?: number },
  ) => ReactElement;
  loadEarlierControl: ReactElement | null;
  failedSendBubbles: ReactNode;
  errorNotice: ReactNode;
  workingFooter: ReactNode;
  loadingNewer: boolean;
  showLatest: () => void;
  unreadJump?: {
    target: UnreadJumpTarget;
    /** Message currently rendering `<UnreadDivider />` above its bubble, even while `target` is gated. */
    dividerMessageId?: string | null;
    top: number;
    loading: boolean;
    /** False until the bottom inset (composer dock) is measured, preventing premature dismissal. */
    ready?: boolean;
    onPress: () => void;
    onSeen: () => void;
  };
}) {
  const tokens = mobileTokens();
  const { showPinnedPage, pinnedTarget, pinnedNewerCursor, behavior, state } = scroll;
  const { jumpTarget } = scroll;
  const { helperViewport } = scroll;
  const mediaViewport = useMemo(
    () => threadMediaViewport(() => helperViewport.current),
    [helperViewport],
  );
  const cellLayouts = useRef(new Map<string, InvertedCellLayout>());
  const itemIndexes = useRef(new Map<string, number>());
  const itemBlocks = useRef(new Map<string, readonly MobileMessage["blocks"][]>());
  const prevDividerKey = useRef<string | undefined>(undefined);
  const liveScroll = useRef({ offset: 0, viewportHeight: 0 });
  const [unreadAbove, setUnreadAbove] = useState(false);
  const itemKeys = useMemo(() => liveItems.map(threadItemKey), [liveItems]);
  const unreadTarget = unreadJump?.target;
  const unreadTargetMessageId =
    unreadTarget?.kind === "message" ? unreadTarget.messageId : undefined;
  const targetItemIndex = useMemo(
    () =>
      unreadTargetMessageId !== undefined
        ? findUnreadItemIndex(liveItems, unreadTargetMessageId)
        : -1,
    [liveItems, unreadTargetMessageId],
  );
  const evaluateUnread = useCallback(() => {
    if (showPinnedPage || !unreadJump || unreadJump.target.kind !== "message") {
      setUnreadAbove(false);
      return;
    }
    if (unreadJump.ready === false) return;
    const visibility = evaluateInvertedUnreadVisibility({
      targetItemIndex,
      itemKeys,
      layouts: cellLayouts.current,
      offset: liveScroll.current.offset,
      viewportHeight: liveScroll.current.viewportHeight,
      topInset: headerClearance.padding,
    });
    if (visibility === "visible") {
      setUnreadAbove(false);
      unreadJump.onSeen();
    } else if (visibility === "above") {
      setUnreadAbove(true);
    }
  }, [showPinnedPage, unreadJump, targetItemIndex, itemKeys, headerClearance.padding]);
  const evaluateUnreadRef = useRef(evaluateUnread);
  evaluateUnreadRef.current = evaluateUnread;

  useLayoutEffect(() => {
    cellLayouts.current.clear();
    itemIndexes.current.clear();
    itemBlocks.current.clear();
    prevDividerKey.current = undefined;
    liveScroll.current = { offset: 0, viewportHeight: 0 };
    setUnreadAbove(false);
  }, [threadKey, showPinnedPage]);

  useLayoutEffect(() => {
    cellLayouts.current.clear();
  }, [bottomInset]);

  const dividerMessageId = unreadJump?.dividerMessageId ?? null;
  const dividerItemIndex = useMemo(
    () => (dividerMessageId !== null ? findUnreadItemIndex(liveItems, dividerMessageId) : -1),
    [liveItems, dividerMessageId],
  );
  useLayoutEffect(() => {
    const next = new Map(itemKeys.map((key, index) => [key, index]));
    for (const [key, index] of itemIndexes.current) {
      if (next.get(key) !== index) cellLayouts.current.delete(key);
    }
    itemIndexes.current = next;
    // Drop a cached measurement only when `<UnreadDivider />` newly mounts (guaranteed height
    // growth) or the target's own blocks change while its cached layout would auto-dismiss.
    const nextDividerKey = dividerItemIndex >= 0 ? itemKeys[dividerItemIndex] : undefined;
    if (nextDividerKey !== undefined && prevDividerKey.current !== nextDividerKey) {
      cellLayouts.current.delete(nextDividerKey);
    }
    prevDividerKey.current = nextDividerKey;
    const targetKey = targetItemIndex >= 0 ? itemKeys[targetItemIndex] : undefined;
    const targetItem = targetItemIndex >= 0 ? liveItems[targetItemIndex] : undefined;
    if (targetKey !== undefined && targetItem !== undefined) {
      const blocksChanged = !sameBlockLists(
        itemBlocks.current.get(targetKey),
        itemBlockLists(targetItem),
      );
      const cached = cellLayouts.current.get(targetKey);
      const { offset, viewportHeight } = liveScroll.current;
      const cachedVisible =
        cached !== undefined &&
        viewportHeight > 0 &&
        cached.y + cached.height <= offset + viewportHeight - headerClearance.padding + 1;
      if (blocksChanged && cachedVisible) {
        cellLayouts.current.delete(targetKey);
      }
    }
    itemBlocks.current = new Map(
      liveItems.map((item, index) => [itemKeys[index]!, itemBlockLists(item)]),
    );
    evaluateUnreadRef.current();
  }, [
    itemKeys,
    liveItems,
    dividerItemIndex,
    targetItemIndex,
    headerClearance.padding,
    evaluateUnread,
  ]);

  const CellRendererComponent = useMemo(
    () =>
      // biome-ignore lint/correctness/noComponentHookFactories: memoized once and reads only refs, so cells never remount.
      function ThreadMessageCell({
        cellKey,
        onLayout,
        onFocusCapture,
        style,
        children,
      }: CellRendererProps) {
        return (
          <View
            style={style}
            onFocusCapture={onFocusCapture}
            onLayout={(event) => {
              onLayout?.(event);
              const { y, height } = event.nativeEvent.layout;
              cellLayouts.current.set(cellKey, { y, height });
              evaluateUnreadRef.current();
            }}
          >
            {children}
          </View>
        );
      },
    [],
  );

  const listHandlers = showPinnedPage ? pinnedListHandlers : scroll.liveListHandlers;
  const mediaHandlers = {
    onLayout(event: Parameters<typeof listHandlers.onLayout>[0]) {
      listHandlers.onLayout?.(event);
      if (!showPinnedPage) {
        liveScroll.current.viewportHeight = event.nativeEvent.layout.height;
        evaluateUnreadRef.current();
      }
      mediaViewport.requestRefresh();
    },
    onContentSizeChange(width: number, height: number) {
      listHandlers.onContentSizeChange?.(width, height);
      if (!showPinnedPage) evaluateUnreadRef.current();
      mediaViewport.requestRefresh();
    },
    onScroll(event: Parameters<typeof listHandlers.onScroll>[0]) {
      listHandlers.onScroll?.(event);
      if (!showPinnedPage) {
        liveScroll.current = {
          offset: event.nativeEvent.contentOffset.y,
          viewportHeight: event.nativeEvent.layoutMeasurement.height,
        };
        evaluateUnreadRef.current();
      }
      mediaViewport.requestRefresh();
    },
  };
  const showUnreadPill =
    !showPinnedPage &&
    unreadJump != null &&
    (unreadJump.target.kind === "older-page" ||
      (unreadJump.target.kind === "message" && unreadAbove));
  const listContentStyle = useMemo(
    () => ({
      paddingBottom: headerClearance.padding,
      paddingTop: bottomInset + 16,
      // An inverted Android list mirrors with scale: -1, so asymmetric padding swaps sides.
      paddingStart:
        Platform.OS === "android" ? columnPadding.paddingEnd : columnPadding.paddingStart,
      paddingEnd: Platform.OS === "android" ? columnPadding.paddingStart : columnPadding.paddingEnd,
    }),
    [headerClearance.padding, bottomInset, columnPadding],
  );

  return (
    // The floor keeps a tall suggestion list from sliding under the transparent header.
    <View
      ref={scroll.helperViewport}
      collapsable={false}
      style={{ flex: 1, minHeight: headerClearance.minHeight, position: "relative" }}
    >
      <ThreadMediaViewportIdleCheck viewport={mediaViewport} />
      <ThreadMediaViewportContext value={mediaViewport}>
        {showPinnedPage ? (
          <ThreadScrollSurface key={`pinned:${jumpTarget ?? pinnedTarget?.messageId ?? threadKey}`}>
            <ScrollView
              key={jumpTarget ?? pinnedTarget?.messageId ?? threadKey}
              ref={scroll.pinnedList}
              style={styles.list}
              // A pinned page always shows the floating jump button (44pt, 12pt from the
              // bottom), so its last message must be able to scroll clear of it.
              contentContainerStyle={{
                paddingTop: headerClearance.padding,
                paddingBottom: bottomInset + 12 + 44 + 16,
                ...columnPadding,
              }}
              keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "none"}
              maintainVisibleContentPosition={messageListPosition}
              scrollEventThrottle={16}
              {...pinnedListHandlers}
              {...mediaHandlers}
            >
              {loadEarlierControl}
              {threadWindowMessages(visibleMessages, pinnedNewerCursor).map((message, index) =>
                renderMessageRow(message, { enableJump: true, index }),
              )}
              {pinnedNewerCursor === null ? failedSendBubbles : null}
              {errorNotice}
              {pinnedNewerCursor === null ? (
                workingFooter
              ) : loadingNewer ? (
                <ActivityIndicator color={tokens.mutedForeground} style={{ marginVertical: 12 }} />
              ) : null}
            </ScrollView>
          </ThreadScrollSurface>
        ) : (
          <ThreadScrollSurface key={`live:${threadKey}`}>
            <FlatList
              key={threadKey}
              ref={scroll.list}
              data={liveItems}
              inverted
              keyExtractor={threadItemKey}
              CellRendererComponent={CellRendererComponent}
              // This callback tracks every row input, including reply, reaction and highlight state.
              extraData={renderMessageRow}
              style={styles.list}
              // On iOS a swipe down hides the keyboard, following the finger; Android keeps it open.
              keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "none"}
              // Inverted, so the bottom padding is the visual top, clear of the transparent header.
              contentContainerStyle={listContentStyle}
              // Follow changes to the recovery card while already at the newest content.
              maintainVisibleContentPosition={liveMessageListPosition}
              scrollEventThrottle={16}
              {...scroll.liveListHandlers}
              {...mediaHandlers}
              ListFooterComponent={loadEarlierControl ?? undefined}
              ListHeaderComponent={
                <View onLayout={() => scroll.performScroll(behavior.current.onLayout())}>
                  {errorNotice}
                  {failedSendBubbles}
                  {workingFooter}
                </View>
              }
              renderItem={renderItem}
              // A screenful of the newest messages draws first and the rest follow in small
              // batches, so opening a chat neither waits on rows off screen nor stalls behind them.
              initialNumToRender={6}
              maxToRenderPerBatch={4}
            />
          </ThreadScrollSurface>
        )}
      </ThreadMediaViewportContext>
      {showUnreadPill ? (
        <ThreadUnreadJumpPill
          top={unreadJump.top}
          loading={unreadJump.loading}
          onPress={unreadJump.onPress}
        />
      ) : null}
      {showPinnedPage || state.detached ? (
        <JumpToLatestButton
          bottomInset={bottomInset}
          insetEnd={columnPadding.paddingEnd}
          unread={state.unread}
          onPress={() => {
            if (showPinnedPage) {
              showLatest();
              return;
            }
            scroll.follow(behavior.current.jumpToLatest());
          }}
        />
      ) : null}
    </View>
  );
}
