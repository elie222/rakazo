import type { ThreadItem } from "@rakazo/core";
import { threadWindowMessages } from "@rakazo/core";
import type { ReactElement, ReactNode } from "react";
import { useCallback, useMemo, useRef, useState } from "react";
import type { ListRenderItem } from "react-native";
import { ActivityIndicator, FlatList, Platform, ScrollView, StyleSheet, View } from "react-native";
import type { MobileMessage } from "../../lib/api/mobile-types";
import { mobileTokens } from "../../lib/appearance/appearance";
import { InlineInputFocusContext } from "../../lib/thread/inline-input-focus";
import type { ThreadColumnPadding } from "../../lib/thread/scroll/thread-edges";
import type { ThreadListScroll } from "../../lib/thread/scroll/thread-list-scroll";
import {
  ThreadMediaViewportContext,
  ThreadMediaViewportIdleCheck,
  threadMediaViewport,
} from "../../lib/thread/scroll/thread-media-viewport";
import type { useThreadPaging } from "../../lib/thread/thread-paging";
import { JumpToLatestButton } from "./thread-list-controls";
import { ThreadScrollSurface } from "./thread-scroll-surface";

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
}) {
  const tokens = mobileTokens();
  const [inlineInputFocused, setInlineInputFocused] = useState(false);
  const inlineFocusCount = useRef(0);
  const onInlineInputFocus = useCallback((focused: boolean) => {
    inlineFocusCount.current = Math.max(0, inlineFocusCount.current + (focused ? 1 : -1));
    setInlineInputFocused(inlineFocusCount.current > 0);
  }, []);
  const { showPinnedPage, pinnedTarget, pinnedNewerCursor, behavior, state } = scroll;
  const { jumpTarget } = scroll;
  const { helperViewport } = scroll;
  const mediaViewport = useMemo(
    () => threadMediaViewport(() => helperViewport.current),
    [helperViewport],
  );
  const listHandlers = showPinnedPage ? pinnedListHandlers : scroll.liveListHandlers;
  const mediaHandlers = {
    onLayout(event: Parameters<typeof listHandlers.onLayout>[0]) {
      listHandlers.onLayout(event);
      mediaViewport.requestRefresh();
    },
    onContentSizeChange(width: number, height: number) {
      listHandlers.onContentSizeChange(width, height);
      mediaViewport.requestRefresh();
    },
    onScroll(event: Parameters<typeof listHandlers.onScroll>[0]) {
      listHandlers.onScroll(event);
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
    <InlineInputFocusContext.Provider value={onInlineInputFocus}>
      <View
        ref={scroll.helperViewport}
        collapsable={false}
        style={{ flex: 1, minHeight: headerClearance.minHeight, position: "relative" }}
      >
        <ThreadMediaViewportIdleCheck viewport={mediaViewport} />
        <ThreadMediaViewportContext value={mediaViewport}>
          {showPinnedPage ? (
            <ThreadScrollSurface
              key={`pinned:${jumpTarget ?? pinnedTarget?.messageId ?? threadKey}`}
            >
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
                keyboardShouldPersistTaps={inlineInputFocused ? "handled" : undefined}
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
                  <ActivityIndicator
                    color={tokens.mutedForeground}
                    style={{ marginVertical: 12 }}
                  />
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
                // This callback tracks every row input, including reply, reaction and highlight state.
                extraData={renderMessageRow}
                style={styles.list}
                // On iOS a swipe down hides the keyboard, following the finger; Android keeps it open.
                keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "none"}
                keyboardShouldPersistTaps={inlineInputFocused ? "handled" : undefined}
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
    </InlineInputFocusContext.Provider>
  );
}
