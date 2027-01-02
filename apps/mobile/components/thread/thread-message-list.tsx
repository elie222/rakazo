import type { LegendListRenderItemProps } from "@legendapp/list/react-native";
import { LegendList } from "@legendapp/list/react-native";
import type { ThreadItem } from "@rakazo/core";
import { threadWindowMessages } from "@rakazo/core";
import type { ReactElement, ReactNode } from "react";
import { useCallback, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Platform, ScrollView, StyleSheet, View } from "react-native";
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
import { TAP_SLOP } from "../ui/drag-safe-pressable";
import { ArchivedReplyBotsProvider } from "./archived-reply-bots";
import { JumpToLatestButton } from "./thread-list-controls";
import { ThreadScrollSurface } from "./thread-scroll-surface";

const styles = StyleSheet.create({
  // Full screen width. Column padding stays on the content so the indicator
  // is drawn on the screen edge rather than inside the column.
  list: { flex: 1 },
});
const messageListPosition = { minIndexForVisible: 0 };
const liveMaintainScrollAtEnd = {
  animated: false,
  on: { dataChange: true, itemLayout: true, layout: true },
} as const;

function threadItemKey(item: ThreadItem<MobileMessage>) {
  return item.kind === "voiceChat" ? item.key : item.message.id;
}

function threadItemType(item: ThreadItem<MobileMessage>): string {
  if (item.kind === "voiceChat") return "voiceChat";
  if (item.message.id.startsWith("progress:")) return "message:progress";
  return item.message.role === "user" ? "message:user" : "message:bot";
}

/**
 * The chat's messages: the live list in chronological order, or the pinned page a search jump
 * opened, with the jump to latest button over either.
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
  renderItem: (info: LegendListRenderItemProps<ThreadItem<MobileMessage>>) => ReactElement | null;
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
}) {
  const tokens = mobileTokens();
  const { showPinnedPage, pinnedTarget, pinnedNewerCursor, behavior, state } = scroll;
  const { jumpTarget } = scroll;
  const pinnedSurfaceKey = pinnedTarget
    ? `${pinnedTarget.messageId}:${pinnedTarget.jumpId ?? 0}`
    : (jumpTarget ?? threadKey);
  const { helperViewport } = scroll;
  const mediaViewport = useMemo(
    () => threadMediaViewport(() => helperViewport.current),
    [helperViewport],
  );
  const listHandlers = showPinnedPage ? pinnedListHandlers : scroll.liveListHandlers;
  const mediaHandlers = useMemo(
    () => ({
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
    }),
    [listHandlers, mediaViewport],
  );
  const listFooter = useMemo(
    () => (
      <View onLayout={() => scroll.performScroll(behavior.current.onLayout())}>
        {errorNotice}
        {failedSendBubbles}
        {workingFooter}
      </View>
    ),
    [scroll, behavior, errorNotice, failedSendBubbles, workingFooter],
  );
  const listContentStyle = useMemo(
    () => ({
      paddingTop: headerClearance.padding,
      paddingBottom: bottomInset + 16,
      ...columnPadding,
    }),
    [headerClearance.padding, bottomInset, columnPadding],
  );
  // A used row holds what the person did in it (a draft, picks, playback), so it stays mounted.
  // A touch that travelled was scrolling. Focus and click cover typing and presses without a
  // touch, as a screen reader makes them.
  const [used, setUsed] = useState({ threadKey, keys: [] as string[] });
  const touchStart = useRef({ x: 0, y: 0 });
  const renderListRow = useCallback(
    (info: LegendListRenderItemProps<ThreadItem<MobileMessage>>) => {
      const keepRow = () => {
        const key = threadItemKey(info.item);
        setUsed((last) => {
          const keys = last.threadKey === threadKey ? last.keys : [];
          return keys.includes(key) ? last : { threadKey, keys: [...keys, key] };
        });
      };
      return (
        <View
          onFocusCapture={keepRow}
          onClickCapture={keepRow}
          onTouchStart={({ nativeEvent }) => {
            touchStart.current = { x: nativeEvent.pageX, y: nativeEvent.pageY };
          }}
          onTouchEnd={({ nativeEvent }) => {
            const { x, y } = touchStart.current;
            if (Math.hypot(nativeEvent.pageX - x, nativeEvent.pageY - y) <= TAP_SLOP) keepRow();
          }}
        >
          {renderItem(info)}
        </View>
      );
    },
    [renderItem, threadKey],
  );

  return (
    <ArchivedReplyBotsProvider messages={visibleMessages}>
      {/* The floor keeps a tall suggestion list from sliding under the transparent header. */}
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
                  <ActivityIndicator
                    color={tokens.mutedForeground}
                    style={{ marginVertical: 12 }}
                  />
                ) : null}
              </ScrollView>
            </ThreadScrollSurface>
          ) : (
            <ThreadScrollSurface key={`live:${threadKey}`}>
              <LegendList
                key={threadKey}
                dataKey={threadKey}
                ref={scroll.list}
                data={liveItems}
                keyExtractor={threadItemKey}
                getItemType={threadItemType}
                // Track only cross-row state that affects settled cells, avoiding full-list redraws on every stream chunk.
                extraData={extraData ?? renderMessageRow}
                style={styles.list}
                // On iOS a swipe down hides the keyboard, following the finger; Android keeps it open.
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "none"}
                contentContainerStyle={listContentStyle}
                alignItemsAtEnd
                initialScrollAtEnd
                maintainScrollAtEnd={liveMaintainScrollAtEnd}
                maintainScrollAtEndThreshold={0}
                maintainVisibleContentPosition
                estimatedItemSize={120}
                drawDistance={500}
                alwaysRender={{ keys: used.threadKey === threadKey ? used.keys : [] }}
                scrollEventThrottle={16}
                {...scroll.liveListHandlers}
                {...mediaHandlers}
                ListHeaderComponent={loadEarlierControl ?? undefined}
                ListFooterComponent={listFooter}
                renderItem={renderListRow}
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
    </ArchivedReplyBotsProvider>
  );
}
