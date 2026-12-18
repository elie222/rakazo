import type { ThreadItem } from "@rakazo/core";
import { threadWindowMessages } from "@rakazo/core";
import type { ReactElement, ReactNode } from "react";
import { useMemo, useRef } from "react";
import type { ListRenderItem, ListViewToken } from "react-native";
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
import type { useThreadPaging } from "../../lib/thread/thread-paging";
import type { ListViewabilityConfig } from "../../lib/thread/thread-unread-jump";
import { threadItemKey } from "../../lib/thread/thread-unread-jump";
import { JumpToLatestButton } from "./thread-list-controls";
import { ThreadScrollSurface } from "./thread-scroll-surface";

const styles = StyleSheet.create({
  // Full screen width. Column padding stays on the content so the indicator
  // is drawn on the screen edge rather than inside the column.
  list: { flex: 1 },
});
const messageListPosition = { minIndexForVisible: 0 };
const liveMessageListPosition = { ...messageListPosition, autoscrollToTopThreshold: 80 };
const fallbackViewabilityConfig: ListViewabilityConfig = { itemVisiblePercentThreshold: 1 };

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
  extraData,
  loadEarlierControl,
  failedSendBubbles,
  errorNotice,
  workingFooter,
  loadingNewer,
  showLatest,
  unreadJumpPill,
  viewabilityConfig,
  onViewableItemsChanged,
  onPinnedViewportChange,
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
  extraData?: unknown;
  loadEarlierControl: ReactElement | null;
  failedSendBubbles: ReactNode;
  errorNotice: ReactNode;
  workingFooter: ReactNode;
  loadingNewer: boolean;
  showLatest: () => void;
  unreadJumpPill?: ReactNode;
  viewabilityConfig?: ListViewabilityConfig;
  onViewableItemsChanged?: (info: { viewableItems: ListViewToken[] }) => void;
  onPinnedViewportChange?: (offset: number, viewportHeight: number) => void;
}) {
  const tokens = mobileTokens();
  const { showPinnedPage, pinnedTarget, pinnedNewerCursor, behavior, state } = scroll;
  const { jumpTarget } = scroll;
  const pinnedSurfaceKey = pinnedTarget
    ? `${pinnedTarget.messageId}:${pinnedTarget.jumpId ?? 0}`
    : (jumpTarget ?? threadKey);
  const { helperViewport } = scroll;
  const onViewableItemsChangedRef = useRef(onViewableItemsChanged);
  onViewableItemsChangedRef.current = onViewableItemsChanged;
  const stableViewabilityConfig = useRef(viewabilityConfig ?? fallbackViewabilityConfig).current;
  const stableOnViewableItemsChanged = useRef((info: { viewableItems: ListViewToken[] }) => {
    onViewableItemsChangedRef.current?.(info);
  }).current;
  const mediaViewport = useMemo(
    () => threadMediaViewport(() => helperViewport.current),
    [helperViewport],
  );
  const pinnedViewportRef = useRef({ offset: 0, height: 0 });
  const previousPinnedSurfaceRef = useRef({ showPinnedPage, pinnedSurfaceKey });
  if (
    previousPinnedSurfaceRef.current.showPinnedPage !== showPinnedPage ||
    previousPinnedSurfaceRef.current.pinnedSurfaceKey !== pinnedSurfaceKey
  ) {
    previousPinnedSurfaceRef.current = { showPinnedPage, pinnedSurfaceKey };
    pinnedViewportRef.current = { offset: 0, height: 0 };
  }
  const listHandlers = showPinnedPage ? pinnedListHandlers : scroll.liveListHandlers;
  const mediaHandlers = {
    onLayout(event: Parameters<typeof listHandlers.onLayout>[0]) {
      listHandlers.onLayout?.(event);
      if (showPinnedPage) {
        const nextHeight = event.nativeEvent.layout.height;
        pinnedViewportRef.current.height = nextHeight;
        onPinnedViewportChange?.(pinnedViewportRef.current.offset, nextHeight);
      }
      mediaViewport.requestRefresh();
    },
    onContentSizeChange(width: number, height: number) {
      listHandlers.onContentSizeChange?.(width, height);
      mediaViewport.requestRefresh();
    },
    onScroll(event: Parameters<typeof listHandlers.onScroll>[0]) {
      listHandlers.onScroll?.(event);
      if (showPinnedPage) {
        const nextOffset = event.nativeEvent.contentOffset.y;
        const nextHeight =
          event.nativeEvent.layoutMeasurement?.height || pinnedViewportRef.current.height;
        pinnedViewportRef.current = { offset: nextOffset, height: nextHeight };
        onPinnedViewportChange?.(nextOffset, nextHeight);
      }
      mediaViewport.requestRefresh();
    },
  };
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
          <ThreadScrollSurface key={`pinned:${pinnedSurfaceKey}`}>
            <ScrollView
              key={pinnedSurfaceKey}
              ref={scroll.pinnedList}
              style={styles.list}
              // A pinned page always shows the floating jump button (44pt, 12pt from the
              // bottom), so its last message must be able to scroll clear of it.
              contentContainerStyle={{
                paddingTop: headerClearance.padding,
                paddingBottom: bottomInset + 12 + 44 + 16,
                ...columnPadding,
              }}
              keyboardShouldPersistTaps="handled"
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
              // Track only cross-row state that affects settled cells, avoiding full-list redraws on every stream chunk.
              extraData={extraData ?? renderMessageRow}
              style={styles.list}
              // On iOS a swipe down hides the keyboard, following the finger; Android keeps it open.
              keyboardShouldPersistTaps="handled"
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
              viewabilityConfig={stableViewabilityConfig}
              onViewableItemsChanged={stableOnViewableItemsChanged}
              // A screenful of the newest messages draws first and the rest follow in small
              // batches, so opening a chat neither waits on rows off screen nor stalls behind them.
              initialNumToRender={6}
              maxToRenderPerBatch={4}
              // Keyboard animation resizes the iOS list on every frame. Keep three screens
              // buffered on either side instead of laying out up to ten in each direction.
              windowSize={Platform.OS === "ios" ? 7 : undefined}
            />
          </ThreadScrollSurface>
        )}
      </ThreadMediaViewportContext>
      {unreadJumpPill}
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
