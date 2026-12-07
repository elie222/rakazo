import { useLingui } from "@lingui/react/macro";
import {
  appendJumpedNewerPage,
  prependJumpedOlderPage,
  visibleThreadMessages,
  visibleThreadOlderCursor,
} from "@rakazo/core";
import { useState } from "react";
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent } from "react-native";
import { rpc } from "../api/api";
import type { MobileMessage } from "../api/mobile-types";
import { errorText } from "../api/user-error";
import type { ThreadListScroll } from "./scroll/thread-list-scroll";
import type { ThreadHistory } from "./thread-history";

type ScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;

function pinnedDistanceFromEnd(event: ScrollEvent) {
  const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
  return contentSize.height - layoutMeasurement.height - contentOffset.y;
}

/**
 * Loads earlier messages above the chat, and newer pages below a jumped window until it reaches the
 * latest message and rejoins the live thread.
 */
export function useThreadPaging({
  history,
  scroll,
  botId,
  groupId,
  visibleMessages,
  anchor,
  setError,
  showLatest,
}: {
  history: ThreadHistory;
  scroll: ThreadListScroll;
  botId?: string;
  groupId?: string;
  visibleMessages: MobileMessage[];
  /** Where a jump target settles below the header. */
  anchor: number;
  setError: (error: string | null) => void;
  showLatest: () => void;
}) {
  const { t } = useLingui();
  const {
    view,
    commitView,
    viewRef,
    historyEpoch,
    pinnedScrollTarget,
    jumpScrollTarget,
    jumpAnchor,
    joinPinnedAfterLayout,
    newerLoadFailed,
    pinnedScrollMetrics,
    loadingOlderContent,
    loadingNewerContent,
  } = history;
  const { hasJumpedWindow, pinnedScrollBack } = scroll;
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadingNewer, setLoadingNewer] = useState(false);

  async function loadNewerMessages() {
    const current = viewRef.current;
    const jumped = current?.jumpedWindow;
    if ((!botId && !groupId) || !jumped || loadingNewerContent.current || newerLoadFailed.current)
      return;
    loadingNewerContent.current = true;
    setLoadingNewer(true);
    const epoch = historyEpoch.current;
    const probe = jumped.probeSeq;
    let visibleUnchanged = false;
    try {
      // Pages come back centered on the seq, so the one after the covered range overlaps what is loaded.
      const page = await rpc("threads/messages", {
        ...(groupId ? { groupId } : { botId: botId! }),
        around: { seq: probe },
      });
      if (
        epoch !== historyEpoch.current ||
        !viewRef.current?.jumpedWindow ||
        viewRef.current.jumpedWindow.threadId !== jumped.threadId ||
        viewRef.current.jumpedWindow.probeSeq !== probe
      )
        return;
      const visibleBefore = visibleThreadMessages(viewRef.current).length;
      const next = appendJumpedNewerPage(viewRef.current, page, page.coveredThroughSeq);
      if (next === viewRef.current) newerLoadFailed.current = true;
      visibleUnchanged = visibleThreadMessages(next).length === visibleBefore;
      commitView(next);
      if (next.jumpedWindow === null) {
        joinPinnedAfterLayout.current = pinnedScrollMetrics.current.content;
      }
    } catch (err) {
      if (
        epoch !== historyEpoch.current ||
        viewRef.current?.jumpedWindow?.threadId !== jumped.threadId ||
        viewRef.current?.jumpedWindow?.probeSeq !== probe
      )
        return;
      newerLoadFailed.current = true;
      setError(errorText(err, t`Could not open message`));
    } finally {
      loadingNewerContent.current = false;
      setLoadingNewer(false);
      if (visibleUnchanged && viewRef.current?.jumpedWindow) loadNewerNearEnd();
    }
  }

  async function loadOlderMessages() {
    const current = viewRef.current ?? view;
    const before = visibleThreadOlderCursor(current);
    if ((!botId && !groupId) || before == null || loadingOlder) return;
    loadingOlderContent.current = true;
    setLoadingOlder(true);
    const epoch = historyEpoch.current;
    const pinned = pinnedScrollTarget.current;
    const wasJumped = Boolean(current?.jumpedWindow);
    try {
      const page = await rpc("threads/messages", {
        ...(groupId ? { groupId } : { botId: botId! }),
        before,
        includePeerReceipts: true,
      });
      if (
        epoch !== historyEpoch.current ||
        pinnedScrollTarget.current !== pinned ||
        visibleThreadOlderCursor(viewRef.current) !== before ||
        Boolean(viewRef.current?.jumpedWindow) !== wasJumped ||
        !viewRef.current
      ) {
        loadingOlderContent.current = false;
        return;
      }
      commitView(prependJumpedOlderPage(viewRef.current, page));
    } catch (err) {
      loadingOlderContent.current = false;
      if (
        epoch !== historyEpoch.current ||
        pinnedScrollTarget.current !== pinned ||
        visibleThreadOlderCursor(viewRef.current) !== before ||
        Boolean(viewRef.current?.jumpedWindow) !== wasJumped
      )
        return;
      setError(errorText(err, t`Could not load earlier messages`));
    } finally {
      setLoadingOlder(false);
    }
  }

  function loadNewerNearEnd() {
    // Wait until the matched row has a real offset. Prefetching from the top
    // of the page changes the content size and lands back on an older reply.
    // A hit that is not drawn (filtered out of the transcript) must not hold
    // that wait, or newer pages never load.
    const targetId = jumpScrollTarget.current ?? pinnedScrollTarget.current?.messageId;
    const targetDrawn =
      targetId != null && visibleMessages.some((message) => message.id === targetId);
    if (jumpAnchor.current.holds() && !targetDrawn) {
      jumpAnchor.current.release();
      jumpScrollTarget.current = null;
    } else if (jumpAnchor.current.blocksPaging(targetDrawn, anchor)) {
      return;
    }
    const { offset, viewport, content } = pinnedScrollMetrics.current;
    // Fetch the next page while a screen of this one is still left to read; a page shorter
    // than the screen never scrolls, so layout and content changes check too.
    if (viewport > 0 && content - viewport - offset < viewport) void loadNewerMessages();
  }

  function updatePinnedScroll(event: ScrollEvent) {
    // Once the page reaches the latest message, the end of it is the live thread.
    if (!hasJumpedWindow && !jumpScrollTarget.current && pinnedDistanceFromEnd(event) <= 80) {
      showLatest();
    }
  }

  const pinnedListHandlers = {
    onLayout: (event: LayoutChangeEvent) => {
      pinnedScrollMetrics.current.viewport = event.nativeEvent.layout.height;
      loadNewerNearEnd();
    },
    onContentSizeChange: (_width: number, height: number) => {
      pinnedScrollMetrics.current.content = height;
      if (scroll.correctHelperResize()) return;
      const jumpOffset = jumpAnchor.current.align(anchor);
      if (jumpOffset != null) scroll.scrollPinnedTo(jumpOffset);
      const armedAt = joinPinnedAfterLayout.current;
      if (armedAt != null && height !== armedAt) {
        joinPinnedAfterLayout.current = null;
        if (
          !jumpAnchor.current.holds() &&
          viewRef.current?.jumpedWindow == null &&
          scroll.pinnedNearEnd()
        ) {
          showLatest();
          return;
        }
      }
      loadNewerNearEnd();
    },
    onScroll: (event: ScrollEvent) => {
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      pinnedScrollMetrics.current = {
        offset: contentOffset.y,
        viewport: layoutMeasurement.height,
        content: contentSize.height,
      };
      scroll.dismissKeyboardOnScrollBack(pinnedScrollBack.current, event);
      loadNewerNearEnd();
    },
    onScrollBeginDrag: (event: ScrollEvent) => {
      pinnedScrollBack.current.onDragStart(event.nativeEvent);
      newerLoadFailed.current = false;
      if (!jumpAnchor.current.holds()) return;
      jumpAnchor.current.release();
      jumpScrollTarget.current = null;
    },
    onScrollEndDrag: (event: ScrollEvent) => {
      pinnedScrollBack.current.onDragEnd();
      updatePinnedScroll(event);
    },
    onMomentumScrollEnd: updatePinnedScroll,
  };

  return { loadingOlder, loadingNewer, loadOlderMessages, pinnedListHandlers };
}
