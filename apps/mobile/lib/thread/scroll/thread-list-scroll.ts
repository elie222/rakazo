import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { ThreadItem } from "@rakazo/core";
import { reconcileThreadScrollState } from "@rakazo/core";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  FlatList,
  LayoutChangeEvent,
  NativeScrollEvent,
  NativeSyntheticEvent,
  ScrollViewInstance,
  ViewInstance,
} from "react-native";
import { Platform } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { useReducedMotion } from "react-native-reanimated";
import type { MobileMessage } from "../../api/mobile-types";
import { helperHeaderOffset, helperOpenTarget } from "../../layout/helper-header-offset";
import type { MobileThreadView, ThreadHistory } from "../thread-history";
import { KeyboardScrollBack } from "./keyboard-scroll-back";
import type { ThreadRowKey, ThreadScrollAction, ThreadScrollState } from "./thread-scroll";
import { LiveIndexScrollController, ThreadScrollBehavior } from "./thread-scroll";

type ScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;
type HelperMeasure = (done: (y: number, cardBottom: number) => void) => void;

/**
 * Scrolling for the chat's two lists: the inverted live list that follows new messages, and the
 * pinned page a search jump opens. Owns follow and detach state, helper card corrections and the
 * jump target's alignment and highlight.
 */
export function useThreadListScroll({
  history,
  threadKey,
  botId,
  groupId,
  anchor,
  visibleBottomInset,
  latestRowKey,
}: {
  history: ThreadHistory;
  threadKey: string | undefined;
  botId?: string;
  groupId?: string;
  /** Where a jump target and an opened helper settle below the header. */
  anchor: number;
  /** Space under the list that the composer does not cover. */
  visibleBottomInset: number;
  latestRowKey: ThreadRowKey;
}) {
  const {
    view,
    viewRef,
    pinnedScrollTarget,
    jumpScrollTarget,
    jumpAnchor,
    joinPinnedAfterLayout,
    loadingOlderContent,
    pinnedScrollMetrics,
  } = history;
  const list = useRef<FlatList<ThreadItem<MobileMessage>>>(null);
  const pinnedList = useRef<ScrollViewInstance>(null);
  const helperViewport = useRef<ViewInstance>(null);
  const helperScrollOffset = useRef(0);
  const helperResize = useRef<(() => void) | null>(null);
  const behavior = useRef(new ThreadScrollBehavior());
  const liveScrollBack = useRef(new KeyboardScrollBack({ inverted: true }));
  const pinnedScrollBack = useRef(new KeyboardScrollBack({ inverted: false }));
  const scrollIdleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const nativeMomentumActive = useRef(false);
  const reducedMotion = useReducedMotion();
  const [state, setState] = useState<ThreadScrollState>(() => behavior.current.state());
  const publish = useCallback((next: ThreadScrollState) => {
    setState((previous) => reconcileThreadScrollState(previous, next));
  }, []);
  // A new object highlights for another 1.2 seconds, even when the row is the same.
  const [highlight, setHighlight] = useState<{ messageId: string } | null>(null);
  useTimeout(() => setHighlight(null), highlight ? 1200 : null, highlight);

  const indexScrollHost = {
    behavior: behavior.current,
    getOffset: () => helperScrollOffset.current,
    setOffset: (offset: number) => {
      helperScrollOffset.current = offset;
    },
    publish,
    onHighlight: (messageId: string) => setHighlight({ messageId }),
    resetIdle: () => {
      clearTimeout(scrollIdleTimer.current);
      nativeMomentumActive.current = false;
    },
    scheduleIdle: () => scheduleScrollIdle(),
    scrollToIndex: (index: number) => {
      list.current?.scrollToIndex({ index, animated: !reducedMotion, viewPosition: 0.5 });
    },
    scrollToOffset: (offset: number) => {
      list.current?.scrollToOffset({ offset, animated: false });
    },
  };
  const indexScroll = useRef<LiveIndexScrollController | null>(null);
  if (!indexScroll.current) indexScroll.current = new LiveIndexScrollController(indexScrollHost);
  else indexScroll.current.setHost(indexScrollHost);

  const cancelIndexScroll = useCallback((syncScroll = false) => {
    indexScroll.current?.cancel(syncScroll);
  }, []);

  useLayoutEffect(() => {
    cancelIndexScroll();
    behavior.current.openThread(threadKey ?? "");
    pinnedScrollTarget.current = null;
    jumpScrollTarget.current = null;
    jumpAnchor.current.release();
    joinPinnedAfterLayout.current = null;
    loadingOlderContent.current = false;
    publish(behavior.current.state());
    return () => {
      clearTimeout(scrollIdleTimer.current);
      nativeMomentumActive.current = false;
      cancelIndexScroll();
    };
  }, [threadKey, publish, cancelIndexScroll]);

  useEffect(() => {
    publish(behavior.current.state());
  }, [threadKey, publish]);

  const viewMatchesTarget = (target: MobileThreadView | null) =>
    Boolean(
      target &&
        ((groupId && target.live.groupId === groupId) ||
          (!groupId && botId && target.live.botId === botId)),
    );
  const pinnedTarget = pinnedScrollTarget.current;
  const pinnedTargetMatches = Boolean(
    pinnedTarget &&
      ((pinnedTarget.botId && pinnedTarget.botId === botId) ||
        (pinnedTarget.groupId && pinnedTarget.groupId === groupId)),
  );
  const currentViewMatches = viewMatchesTarget(view);
  const showPinnedPage = Boolean(
    jumpScrollTarget.current ||
      (currentViewMatches && view?.jumpedWindow != null) ||
      pinnedTargetMatches,
  );
  const hasJumpedWindow = Boolean(
    showPinnedPage && currentViewMatches && view?.jumpedWindow != null,
  );

  function performScroll(action: ThreadScrollAction) {
    if (!action || showPinnedPage) return;
    cancelIndexScroll();
    behavior.current.onProgrammaticScroll();
    list.current?.scrollToOffset({
      offset: 0,
      animated: action === "smooth" && !reducedMotion,
    });
  }

  /** Scrolls the inverted live list to a target message (re-resolving its index on retries). */
  function scrollToLiveIndex(messageId: string, resolveIndex: () => number) {
    if (showPinnedPage) return;
    indexScroll.current?.scrollTo(messageId, resolveIndex);
  }

  /** Runs a scroll behavior step, then publishes the state it leaves. */
  function follow(action: ThreadScrollAction) {
    performScroll(action);
    publish(behavior.current.state());
  }

  function pinnedNearEnd() {
    const { offset, viewport, content } = pinnedScrollMetrics.current;
    return viewport > 0 && content - viewport - offset <= 80;
  }

  function scrollPinnedTo(offset: number) {
    pinnedList.current?.scrollTo({ y: offset, animated: false });
    pinnedScrollMetrics.current.offset = offset;
  }

  function finishProgrammaticJump() {
    indexScroll.current?.finishIfIdle();
  }

  function scheduleScrollIdle() {
    clearTimeout(scrollIdleTimer.current);
    // Every scroll event renews the fallback. Native momentum gets a longer
    // grace period, but a missing momentum-end must still recover after silence.
    scrollIdleTimer.current = setTimeout(
      () => {
        nativeMomentumActive.current = false;
        finishProgrammaticJump();
        follow(behavior.current.onUserMomentumEnd());
      },
      nativeMomentumActive.current ? 1000 : 200,
    );
  }

  function trackUserScroll(offset: number) {
    const previous = behavior.current.state();
    const next = behavior.current.onUserScroll(offset);
    if (reconcileThreadScrollState(previous, next) !== previous) publish(next);
  }

  function updateUserScroll(event: ScrollEvent) {
    // Inverted FlatList: contentOffset.y is distance from the latest messages.
    scheduleScrollIdle();
    trackUserScroll(event.nativeEvent.contentOffset.y);
  }

  /** Keeps an opened or closed helper card's header where it was tapped. */
  function helperToggle(measure: HelperMeasure, toggle: () => void, opening: boolean) {
    if (Platform.OS !== "ios") {
      toggle();
      return;
    }
    measure((before) => {
      const correct = () => {
        requestAnimationFrame(() =>
          measure((after, cardBottom) => {
            helperViewport.current?.measureInWindow((_x, y, _width, height) => {
              const target = opening
                ? helperOpenTarget({
                    headerY: before,
                    cardBottom: cardBottom + before - after,
                    topLimit: anchor,
                    visibleBottom: y + height - visibleBottomInset,
                  })
                : before;
              if (showPinnedPage) {
                pinnedList.current?.scrollTo({
                  y: helperHeaderOffset(pinnedScrollMetrics.current.offset, after, target),
                  animated: false,
                });
              } else {
                const offset = helperHeaderOffset(helperScrollOffset.current, target, after);
                list.current?.scrollToOffset({ offset, animated: false });
                // The settled list ignores this scroll's event, so record where it now sits.
                helperScrollOffset.current = offset;
                trackUserScroll(offset);
              }
            });
          }),
        );
      };
      helperResize.current = correct;
      toggle();
      // A helper without a body may not change the list's content size.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (helperResize.current === correct) {
            helperResize.current = null;
            correct();
          }
        }),
      );
    });
  }

  /** Runs a pending helper correction for a content size change; true when one ran. */
  function correctHelperResize(onCorrect?: () => void) {
    const correctHelper = helperResize.current;
    if (!correctHelper) return false;
    helperResize.current = null;
    onCorrect?.();
    correctHelper();
    return true;
  }

  /** Scrolls a pinned page to its jump target once that row is laid out, and highlights it. */
  function layoutJumpRow(messageId: string, y: number, index: number) {
    const offset = jumpAnchor.current.onMessageLayout(messageId, y, index, anchor);
    if (offset == null) return;
    scrollPinnedTo(offset);
    setHighlight({ messageId });
    requestAnimationFrame(() => {
      const again = jumpAnchor.current.align(anchor);
      if (again != null) scrollPinnedTo(again);
    });
  }

  function dismissKeyboardOnScrollBack(scrollBack: KeyboardScrollBack, event: ScrollEvent) {
    if (scrollBack.onScroll(event.nativeEvent) && Platform.OS === "ios") {
      KeyboardController.dismiss();
    }
  }

  const liveListHandlers = {
    onScrollBeginDrag: (event: ScrollEvent) => {
      clearTimeout(scrollIdleTimer.current);
      nativeMomentumActive.current = false;
      cancelIndexScroll();
      behavior.current.onUserDragStart();
      liveScrollBack.current.onDragStart(event.nativeEvent);
    },
    onScroll: (event: ScrollEvent) => {
      const offset = event.nativeEvent.contentOffset.y;
      helperScrollOffset.current = offset;
      dismissKeyboardOnScrollBack(liveScrollBack.current, event);
      if (behavior.current.isTrackingUserScroll()) {
        updateUserScroll(event);
      } else if (behavior.current.isProgrammaticJumpActive()) {
        scheduleScrollIdle();
        publish(behavior.current.onProgrammaticScrollTo(offset));
      }
    },
    // Keep tracking after release: a fling can cross the threshold mid-momentum.
    onScrollEndDrag: (event: ScrollEvent) => {
      if (behavior.current.isTrackingUserScroll()) updateUserScroll(event);
      behavior.current.onUserDragEnd();
      liveScrollBack.current.onDragEnd();
      scheduleScrollIdle();
    },
    onMomentumScrollBegin: () => {
      nativeMomentumActive.current = true;
      scheduleScrollIdle();
    },
    onMomentumScrollEnd: (event: ScrollEvent) => {
      nativeMomentumActive.current = false;
      helperScrollOffset.current = event.nativeEvent.contentOffset.y;
      if (behavior.current.isTrackingUserScroll()) {
        updateUserScroll(event);
      } else if (behavior.current.isProgrammaticJumpActive()) {
        publish(behavior.current.onProgrammaticScrollTo(event.nativeEvent.contentOffset.y));
        finishProgrammaticJump();
      }
      clearTimeout(scrollIdleTimer.current);
      follow(behavior.current.onUserMomentumEnd());
    },
    onScrollToIndexFailed: ({
      averageItemLength,
    }: {
      index: number;
      averageItemLength: number;
    }) => {
      indexScroll.current?.onScrollToIndexFailed(averageItemLength);
    },
    onLayout: (event: LayoutChangeEvent) => {
      follow(behavior.current.onLayout(event.nativeEvent.layout.height));
    },
    onContentSizeChange: (_width: number, height: number) => {
      if (correctHelperResize(() => publish(behavior.current.onContentSizeChanged(height)))) {
        return;
      }
      publish(behavior.current.onContentSizeChanged(height));
      if (loadingOlderContent.current) {
        loadingOlderContent.current = false;
        return;
      }
      const current = viewRef.current;
      const currentMatches = viewMatchesTarget(current);
      const blocked = Boolean(
        behavior.current.isProgrammaticJumpActive() ||
          jumpScrollTarget.current ||
          (currentMatches && current?.jumpedWindow != null) ||
          (pinnedScrollTarget.current &&
            ((pinnedScrollTarget.current.botId && pinnedScrollTarget.current.botId === botId) ||
              (pinnedScrollTarget.current.groupId &&
                pinnedScrollTarget.current.groupId === groupId))) ||
          (currentMatches && current?.expandedHistory),
      );
      follow(behavior.current.onContentChanged(blocked, latestRowKey));
    },
  };

  return {
    list,
    pinnedList,
    helperViewport,
    behavior,
    pinnedScrollBack,
    state,
    setState,
    publish,
    showPinnedPage,
    jumpTarget: jumpScrollTarget.current,
    pinnedTarget,
    hasJumpedWindow,
    highlightedMessageId: highlight?.messageId ?? null,
    performScroll,
    cancelIndexScroll,
    scrollToLiveIndex,
    follow,
    pinnedNearEnd,
    scrollPinnedTo,
    helperToggle,
    correctHelperResize,
    layoutJumpRow,
    dismissKeyboardOnScrollBack,
    liveListHandlers,
  };
}

export type ThreadListScroll = ReturnType<typeof useThreadListScroll>;
