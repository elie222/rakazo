import { useLingui } from "@lingui/react/macro";
import type {
  Bot,
  ComputerStatus,
  Routine,
  ThreadMessage,
  ThreadSnapshot,
} from "@rakazo/contracts";
import type { UnreadJumpOutcome, UnreadJumpProgress } from "@rakazo/core";
import {
  advanceThreadWindowPage,
  executeUnreadJump,
  foldPeerReplies,
  isUnreadJumpCurrent,
  jumpTargetId,
  leaveThreadWindow,
  mergeLiveTailIntoWindow,
  nextThreadWindowProbe,
  openThreadWindow,
  searchHitThreadTarget,
} from "@rakazo/core";
import { fetchFresh } from "@rakazo/core/query";
import { bestEffort } from "@rakazo/logging/best-effort";
import { toast } from "@rakazo/ui-web";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SetURLSearchParams } from "react-router-dom";
import type { SpaceQueries } from "../../../lib/query/query";
import { queryClient } from "../../../lib/query/query";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";
import type { Panel } from "../right-panel-state";
import type { ThreadState } from "./use-thread-state";
import { projectVisibleWebMessages } from "./use-transcript-view";

type JumpTarget = { botId?: string; groupId?: string; messageId: string };

export type { UnreadJumpOutcome };

export type TranscriptScrollRequest = {
  messageId: string;
  nonce: number;
  align?: "start" | "center";
};

/**
 * Opening a chat at a message: search hits and deep links (`?m=`, `?routine=`), reply quotes,
 * and the first scroll to the end of a newly opened chat.
 */
export function useMessageJump({
  rpc,
  queries,
  thread,
  commitComputer,
  transcript,
  active,
  inGroup,
  groupId,
  activeBotId,
  activeGroupId,
  searchParams,
  setSearchParams,
  setPanel,
  setPanelState,
  editRoutine,
  resetRoutineTarget,
  unread,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  queries: SpaceQueries;
  thread: ThreadState;
  commitComputer: (next: ComputerStatus | null) => void;
  transcript: ReturnType<typeof foldPeerReplies>;
  active: Bot | undefined;
  inGroup: boolean;
  groupId: string | undefined;
  activeBotId: RefObject<string | undefined>;
  activeGroupId: RefObject<string | undefined>;
  searchParams: URLSearchParams;
  setSearchParams: SetURLSearchParams;
  setPanel: (panel: Panel) => void;
  setPanelState: Dispatch<SetStateAction<Panel>>;
  editRoutine: (routine: Routine) => void;
  resetRoutineTarget: () => void;
  unread?: { afterSeq: number | null; meId?: string; showToolActivity: boolean };
}) {
  const { t } = useLingui();
  const {
    snapshot,
    snapshotRef,
    setNewerCursor,
    commitSnapshot,
    routines,
    setRoutines,
    routinesBotId,
    setRoutinesBotId,
    expandedHistoryThread,
    historyEpoch,
    messageScroll,
    pinnedAroundRef,
  } = thread;
  const jumpGeneration = useRef(0);
  const unreadProgressRef = useRef<UnreadJumpProgress<ThreadSnapshot> | null>(null);
  const loadingNewerRef = useRef(false);
  const newerLoadFailedRef = useRef(false);
  const [loadingNewer, setLoadingNewer] = useState(false);
  const [scrollRequest, setScrollRequest] = useState<TranscriptScrollRequest | null>(null);
  const clearScrollRequest = useCallback(() => setScrollRequest(null), []);
  const initiallyScrolledThread = useRef<string | null>(null);
  const searchParamsRef = useRef(searchParams);
  searchParamsRef.current = searchParams;
  // Leaving the chats (another page) unmounts this hook while its refs still name the last chat.
  // A layout effect, because a page still loading only hides the shell under Suspense, which
  // cleans up layout effects but not passive ones.
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /**
   * Strips a finished jump from the address so a refresh does not repeat it. The setter from the
   * render that started the jump navigates to that render's chat, so it runs only while that chat
   * is still open, on this page, and still asks for this message.
   */
  function clearJumpParam(target: JumpTarget) {
    if (!mounted.current) return;
    if (target.groupId && activeGroupId.current !== target.groupId) return;
    if (target.botId && activeBotId.current !== target.botId) return;
    const next = new URLSearchParams(searchParamsRef.current);
    if (next.get("m") !== target.messageId) return;
    next.delete("m");
    setSearchParams(next, { replace: true });
  }

  async function jumpToMessage(target: JumpTarget) {
    const threadTarget = searchHitThreadTarget(target);
    const epoch = historyEpoch.current;
    jumpGeneration.current += 1;
    unreadProgressRef.current = null;
    const jumpId = jumpGeneration.current;
    const [snap, page] = await Promise.all([
      rpc.threads.get(threadTarget),
      rpc.threads.messages({ ...threadTarget, around: { messageId: target.messageId } }),
    ]);
    // The epoch check drops a jump that raced a conversation clear (or a bot switch): applying
    // the fetched page would pin deleted messages that every later refresh keeps restoring.
    // jumpId drops an older jump that finished after a newer click.
    if (epoch !== historyEpoch.current || jumpId !== jumpGeneration.current) return;
    if (target.groupId && activeGroupId.current !== target.groupId) return;
    if (target.botId && activeBotId.current !== target.botId) return;
    // A reply folded under its peer marker counts: the transcript expands the marker to show it.
    const pageTranscript = foldPeerReplies(page.messages, { includePeerReceipts: true });
    // A relay's dropped marker (e.g. a search hit) lands on its "Messaged X" receipt.
    const messageId = jumpTargetId(pageTranscript, target.messageId);
    const targetInPage =
      pageTranscript.markerOf.has(messageId) ||
      pageTranscript.messages.some((message) => message.id === messageId);
    const opened = targetInPage
      ? mergeLiveTailIntoWindow(openThreadWindow(snap, page), snapshotRef?.current ?? null)
      : null;
    expandedHistoryThread.current = targetInPage ? page.threadId : null;
    pinnedAroundRef.current = opened
      ? {
          ...threadTarget,
          messageId,
          threadId: page.threadId,
          newerCursor: opened.newerCursor,
          coveredThroughSeq: page.coveredThroughSeq ?? undefined,
        }
      : null;
    newerLoadFailedRef.current = false;
    setNewerCursor?.(opened ? opened.newerCursor : null);
    if (targetInPage) initiallyScrolledThread.current = page.threadId;
    commitSnapshot(opened?.snapshot ?? snap);
    if (threadTarget.botId) {
      commitComputer(snap.computer ?? null);
      // Don't block parent-scroll on routines metadata; a list failure must not abort the jump.
      void fetchFresh(
        queryClient,
        queries.routines.list.queryOptions({ input: { botId: threadTarget.botId } }),
      )
        .then((routines) => {
          if (epoch !== historyEpoch.current || jumpId !== jumpGeneration.current) return;
          if (activeBotId.current !== threadTarget.botId) return;
          setRoutines(routines);
          setRoutinesBotId(threadTarget.botId);
        })
        .catch(() => undefined);
    } else {
      commitComputer(null);
      setRoutines([]);
      setRoutinesBotId(null);
    }
    if (targetInPage) {
      // The transcript owns the scroll: it retries until the pinned row is
      // mounted and unfollows the tail, so live commits cannot cancel it.
      setScrollRequest({ messageId, nonce: jumpId });
    } else {
      window.requestAnimationFrame(() => {
        if (epoch !== historyEpoch.current || jumpId !== jumpGeneration.current) return;
        const element = messageScroll.current;
        if (element) {
          element.scrollTop = element.scrollHeight;
          initiallyScrolledThread.current = page.threadId;
        }
      });
    }
  }

  // The routine panel copies a routine's data into local draft state at click time
  // rather than deriving it from `active`, so it goes stale across a bot switch —
  // without this, Save on bot B could silently update bot A's routine.
  useEffect(() => {
    resetRoutineTarget();
    setPanelState((current) => (current === "routine" ? null : current));
    newerLoadFailedRef.current = false;
    unreadProgressRef.current = null;
  }, [active?.id, groupId]);

  useEffect(() => {
    const messageId = searchParams.get("m");
    const routineId = searchParams.get("routine");
    if (inGroup && groupId && messageId) {
      const target = { groupId, messageId };
      // Keep expandedHistoryThread; only strip the jump URL so refresh does not remount.
      void jumpToMessage(target).finally(() => clearJumpParam(target));
      return;
    }
    if (!active) return;
    if (routineId && routinesBotId === active.id) {
      const routine = routines.find((item) => item.id === routineId);
      if (routine) {
        editRoutine(routine);
        setPanel("routine");
      } else {
        setPanel("settings");
      }
      const next = new URLSearchParams(searchParams);
      next.delete("routine");
      setSearchParams(next, { replace: true });
    }
    if (messageId) {
      const target = { botId: active.id, messageId };
      void jumpToMessage(target).finally(() => clearJumpParam(target));
    }
  }, [active?.id, groupId, inGroup, routines, routinesBotId, searchParams, setSearchParams]);

  const transcriptRef = useRef(transcript);
  useLayoutEffect(() => {
    transcriptRef.current = transcript;
  }, [transcript]);

  useLayoutEffect(() => {
    const pin = pinnedAroundRef.current;
    if (inGroup) {
      if (!groupId || !snapshot || snapshot.groupId !== groupId) return;
      if (initiallyScrolledThread.current === snapshot.threadId) return;
      if (expandedHistoryThread.current === snapshot.threadId) return;
      if (pin?.groupId === groupId) return;
    } else {
      if (!active || !snapshot || snapshot.botId !== active.id) return;
      if (initiallyScrolledThread.current === snapshot.threadId) return;
      if (expandedHistoryThread.current === snapshot.threadId) return;
      if (pin?.botId === active.id) return;
    }
    const element = messageScroll.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    initiallyScrolledThread.current = snapshot.threadId;
  }, [active, groupId, inGroup, snapshot?.botId, snapshot?.groupId, snapshot?.threadId]);

  const jumpToMessageRef = useRef(jumpToMessage);
  jumpToMessageRef.current = jumpToMessage;
  const jumpToReplyMessage = useCallback((replyId: string) => {
    const messageId = jumpTargetId(transcriptRef.current, replyId);
    const inTranscript =
      transcriptRef.current.markerOf.has(messageId) ||
      document.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
    if (inTranscript) {
      // Cancel any in-flight around-fetch so it cannot overwrite this scroll.
      jumpGeneration.current += 1;
      setScrollRequest({ messageId, nonce: jumpGeneration.current });
      return;
    }
    const targetGroupId = activeGroupId.current;
    if (targetGroupId) {
      void bestEffort(
        "jump to replied group message",
        jumpToMessageRef.current({ groupId: targetGroupId, messageId }),
      );
      return;
    }
    const targetBotId = activeBotId.current;
    if (targetBotId) {
      void bestEffort(
        "jump to replied message",
        jumpToMessageRef.current({ botId: targetBotId, messageId }),
      );
    }
  }, []);

  /** Opens the page around the first unread message after `readSeq` (with resumable forward probe). */
  const jumpToUnread = useCallback(
    async (
      readSeq: number,
      options: { meId?: string; showToolActivity: boolean },
    ): Promise<UnreadJumpOutcome> => {
      const targetGroupId = activeGroupId.current;
      const targetBotId = targetGroupId ? undefined : activeBotId.current;
      if (!targetGroupId && !targetBotId) return "aborted";
      const threadTarget = targetGroupId ? { groupId: targetGroupId } : { botId: targetBotId! };
      const epoch = historyEpoch.current;
      jumpGeneration.current += 1;
      const jumpId = jumpGeneration.current;
      const result = await executeUnreadJump({
        readUpToSeq: readSeq,
        meId: options.meId,
        progress: unreadProgressRef.current,
        stillCurrent: () =>
          isUnreadJumpCurrent({
            epoch,
            currentEpoch: () => historyEpoch.current,
            jumpId,
            currentJumpId: () => jumpGeneration.current,
            target: threadTarget,
            currentBotId: () => activeBotId.current,
            currentGroupId: () => activeGroupId.current,
          }),
        fetchSnapshot: () => rpc.threads.get(threadTarget),
        fetchAround: (seq) => rpc.threads.messages({ ...threadTarget, around: { seq } }),
        getLiveSnapshot: () => snapshotRef?.current ?? null,
        visibleMessages: (messages) =>
          projectVisibleWebMessages(messages, options.showToolActivity),
      });
      if (result.status === "aborted") return "aborted";
      if (result.status === "empty") {
        unreadProgressRef.current = null;
        return "empty";
      }
      if (result.status === "exhausted") {
        unreadProgressRef.current = result.progress;
        return "exhausted";
      }
      unreadProgressRef.current = null;
      const next = result.window.snapshot;
      expandedHistoryThread.current = next.threadId;
      pinnedAroundRef.current = {
        ...threadTarget,
        messageId: result.messageId,
        threadId: next.threadId,
        newerCursor: result.window.newerCursor,
        coveredThroughSeq: result.coveredThroughSeq,
        probeSeq: result.probeSeq,
      };
      newerLoadFailedRef.current = false;
      setNewerCursor?.(result.window.newerCursor);
      initiallyScrolledThread.current = next.threadId;
      commitSnapshot(next);
      setScrollRequest({ messageId: result.messageId, nonce: jumpId, align: "start" });
      return "landed";
    },
    [
      rpc,
      historyEpoch,
      activeGroupId,
      activeBotId,
      expandedHistoryThread,
      pinnedAroundRef,
      snapshotRef,
      setNewerCursor,
      commitSnapshot,
    ],
  );

  /** Loads the next newer page while viewing an older pinned window until it reaches live. */
  const loadNewer = useCallback(async () => {
    const pinned = pinnedAroundRef.current;
    const currentSnap = snapshotRef?.current ?? snapshot;
    if (
      pinned?.newerCursor == null ||
      !currentSnap ||
      loadingNewerRef.current ||
      newerLoadFailedRef.current
    ) {
      return;
    }
    const threadTarget = pinned.groupId ? { groupId: pinned.groupId } : { botId: pinned.botId! };
    const epoch = historyEpoch.current;
    const probe = nextThreadWindowProbe(
      pinned.newerCursor,
      pinned.coveredThroughSeq,
      pinned.probeSeq,
    );
    loadingNewerRef.current = true;
    setLoadingNewer(true);
    let visibleUnchanged = false;
    try {
      const page = await rpc.threads.messages({ ...threadTarget, around: { seq: probe } });
      const latestSnap = snapshotRef?.current;
      if (epoch !== historyEpoch.current || pinnedAroundRef.current !== pinned || !latestSnap) {
        return;
      }
      const step = advanceThreadWindowPage<ThreadMessage, ThreadSnapshot>({
        snapshot: latestSnap,
        newerCursor: pinned.newerCursor,
        probe,
        page,
        carriedCoverage: pinned.coveredThroughSeq,
      });
      if (step.stalled) newerLoadFailedRef.current = true;
      visibleUnchanged = step.visibleUnchanged;
      pinnedAroundRef.current = {
        ...pinned,
        newerCursor: step.newerCursor,
        coveredThroughSeq: step.coverage,
        probeSeq: step.probe,
      };
      setNewerCursor?.(step.newerCursor);
      commitSnapshot(step.snapshot);
    } catch (error) {
      if (epoch !== historyEpoch.current || pinnedAroundRef.current !== pinned) return;
      newerLoadFailedRef.current = true;
      toast.error(errorText(error, t`Could not load newer messages`));
    } finally {
      loadingNewerRef.current = false;
      setLoadingNewer(false);
      if (
        visibleUnchanged &&
        pinnedAroundRef.current?.newerCursor != null &&
        !newerLoadFailedRef.current
      ) {
        void bestEffort("load next newer thread page", loadNewer());
      }
    }
  }, [
    rpc,
    historyEpoch,
    pinnedAroundRef,
    snapshotRef,
    snapshot,
    setNewerCursor,
    commitSnapshot,
    t,
  ]);

  const retryNewer = useCallback(() => {
    newerLoadFailedRef.current = false;
  }, []);

  /** Leaves an older pinned window and restores the live latest messages. */
  const showLatest = useCallback(() => {
    const pinned = pinnedAroundRef.current;
    if (!pinned) return;
    const currentSnap = snapshotRef?.current ?? snapshot;
    pinnedAroundRef.current = null;
    unreadProgressRef.current = null;
    expandedHistoryThread.current = null;
    newerLoadFailedRef.current = false;
    setNewerCursor?.(null);
    jumpGeneration.current += 1;
    if (currentSnap && pinned.newerCursor !== null) {
      commitSnapshot(leaveThreadWindow(currentSnap, pinned.newerCursor));
    }
  }, [
    pinnedAroundRef,
    expandedHistoryThread,
    snapshotRef,
    snapshot,
    setNewerCursor,
    commitSnapshot,
  ]);

  const unreadAfterSeq = unread?.afterSeq ?? null;
  const unreadMeId = unread?.meId;
  const unreadShowToolActivity = unread?.showToolActivity ?? false;
  const onJumpToUnread = useCallback(
    (): Promise<UnreadJumpOutcome> =>
      unreadAfterSeq === null
        ? Promise.resolve("aborted")
        : jumpToUnread(unreadAfterSeq, {
            meId: unreadMeId,
            showToolActivity: unreadShowToolActivity,
          }),
    [unreadAfterSeq, jumpToUnread, unreadMeId, unreadShowToolActivity],
  );

  return {
    scrollRequest,
    clearScrollRequest,
    jumpToReplyMessage,
    jumpToUnread,
    loadNewer,
    loadingNewer,
    showLatest,
    transcriptProps: {
      scrollRef: messageScroll,
      scrollRequest,
      onScrollRequestHandled: clearScrollRequest,
      onJumpToMessage: jumpToReplyMessage,
      onJumpToUnread,
      loadingNewer,
      onLoadNewer: loadNewer,
      onRetryNewer: retryNewer,
      onShowLatest: showLatest,
    },
  };
}
