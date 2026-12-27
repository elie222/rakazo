import { useLingui } from "@lingui/react/macro";
import { errorCode, isRetryableError, reconcileRefreshedThread } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useFocusEffect } from "expo-router";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useCallback, useEffect, useRef } from "react";
import { captureApiRequestContext, rpc, selectedSpaceId } from "../api/api";
import { mobileThreadRefreshResult } from "../api/mobile-types";
import { currentSessionGeneration } from "../api/session";
import { errorText } from "../api/user-error";
import { isVerifiedScopeCurrent } from "../api/verified-scope";
import type { SavedChatsScope } from "../inbox/saved-chats";
import {
  currentSavedChatsScope,
  liveSavedChatsScope,
  matchesSavedChat,
  readSavedThread,
  savedChatsScope,
  savedChatTarget,
  writeSavedThread,
} from "../inbox/saved-chats";
import { restoredChatMissing } from "../navigation/restored-chat";
import { onNotificationThreadOpened } from "../notifications/notification-open";
import { onConversationCleared } from "./conversation-cleared";
import { threadRefreshDelayMs } from "./refresh";
import type { ThreadListScroll } from "./scroll/thread-list-scroll";
import type { ThreadHistory } from "./thread-history";
import { useThreadLiveSubscription } from "./thread-live";
import type { ThreadJump } from "./thread-window";
import { applyThreadMessageJump, showLatestThread } from "./thread-window";

/**
 * Keeps the chat's snapshot current: the saved copy until live data arrives, refreshes, the live
 * stream, the safety refresh, saving the latest messages, and search jumps.
 *
 * Effect order matters and matches the screen before this hook was split out: the live
 * subscription bumps the history epoch before the search jump effect captures it, and the pending
 * save flush runs before a new save is scheduled.
 */
export function useThreadSync({
  history,
  scroll,
  botId,
  sideThreadId,
  chatThreadId,
  groupId,
  messageId,
  readOnly,
  foreground,
  focused,
  sessionEpoch,
  userId,
  activeBotId,
  activeGroupId,
  readVisibleTarget,
  setExpandedPeerMarkers,
  setError,
  onRefreshed,
  refreshMentionBots,
  markReadIfVisible,
}: {
  history: ThreadHistory;
  scroll: ThreadListScroll;
  botId?: string;
  sideThreadId?: string;
  /** The bot's chat for this person, which changes when the bot switches to private chats. */
  chatThreadId?: string;
  groupId?: string;
  /** A search hit to open the chat around. */
  messageId?: string;
  readOnly: boolean;
  foreground: boolean;
  focused: boolean;
  sessionEpoch: number;
  /** The signed-in person: another member's message is new to them, their own is not. */
  userId: string;
  activeBotId: RefObject<string | undefined>;
  activeGroupId: RefObject<string | undefined>;
  readVisibleTarget: RefObject<string | null>;
  setExpandedPeerMarkers: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setError: (error: string | null) => void;
  /** A refresh for the chat on screen finished, committed or not. */
  onRefreshed: (threadKey: string | undefined) => void;
  refreshMentionBots: () => Promise<unknown>;
  markReadIfVisible: () => void;
}) {
  const { t } = useLingui();
  const {
    snap,
    showingSaved,
    setShowingSaved,
    commitSnap,
    snapRef,
    snapshotOrigin,
    pendingSave,
    expandedHistoryThread,
    historyEpoch,
    jumpGeneration,
    refreshGeneration,
    pinnedAroundRef,
    jumpScrollTarget,
    jumpAnchor,
  } = history;
  const handledNotificationJump = useRef<{
    botId?: string;
    groupId?: string;
    messageId: string;
    sessionEpoch: number;
  } | null>(null);

  function isCurrentTarget(targetBotId: string | undefined, targetGroupId: string | undefined) {
    return activeBotId.current === targetBotId && activeGroupId.current === targetGroupId;
  }

  function showSavedFromScope(scope: SavedChatsScope) {
    if (sideThreadId) return;
    const target = savedChatTarget({ botId, groupId });
    const onScreen = snapRef.current;
    if (onScreen && savedChatTarget(onScreen) === target) return;
    const saved = readSavedThread(scope, target, chatThreadId);
    if (!saved) return;
    snapshotOrigin.current = scope;
    commitSnap(saved);
    setShowingSaved(true);
  }

  /** Shows the chat's saved copy until live data for it arrives; never under a search jump. */
  function showSavedThread(signal: AbortSignal): Promise<void> {
    if (sideThreadId) return Promise.resolve();
    const target = savedChatTarget({ botId, groupId });
    // Another chat's messages must never stay on screen under this chat's name.
    if (snapRef.current && !matchesSavedChat(snapRef.current, target, chatThreadId)) {
      commitSnap(null);
      setShowingSaved(false);
    }
    const show = (scope: SavedChatsScope) => {
      if (messageId) return;
      showSavedFromScope(scope);
    };
    // A Space whose scope this session already read shows the copy at once, without waiting
    // on the keychain reads that find the scope.
    const known = currentSavedChatsScope();
    if (known) {
      show(known);
      return Promise.resolve();
    }
    // bestEffort logs a scope/keychain failure and resolves undefined, so it never rejects the
    // await in the live subscription; the cursor then falls back to -1.
    return bestEffort("load saved thread scope", savedChatsScope()).then((scope) => {
      if (!signal.aborted && scope) show(scope);
    });
  }

  // A reconnect must follow the open chat even if the server now chooses
  // a different default Space for an unscoped request.
  function threadContext() {
    const scope = snapshotOrigin.current ?? currentSavedChatsScope();
    if (scope && isVerifiedScopeCurrent(scope)) return captureApiRequestContext(scope.spaceId);
    return captureApiRequestContext();
  }

  async function refresh() {
    if (!botId && !groupId) return;
    const targetBotId = botId;
    const targetGroupId = groupId;
    const epoch = historyEpoch.current;
    const origin = {
      sessionGeneration: currentSessionGeneration(),
      selectionId: selectedSpaceId(),
    };
    const generation = ++refreshGeneration.current;
    const next = await rpc(
      "threads/get",
      targetGroupId ? { groupId: targetGroupId } : { botId: targetBotId!, sideThreadId },
      { requestContext: await threadContext() },
    ).catch((error: unknown) => {
      const chatId = sideThreadId ?? targetGroupId ?? targetBotId;
      if (chatId && errorCode(error) === "NOT_FOUND") restoredChatMissing(chatId);
      throw error;
    });
    if (
      origin.sessionGeneration !== currentSessionGeneration() ||
      origin.selectionId !== selectedSpaceId()
    )
      return;
    const scope = await liveSavedChatsScope();
    if (
      !scope ||
      scope.sessionGeneration !== origin.sessionGeneration ||
      scope.selectionId !== origin.selectionId ||
      !isVerifiedScopeCurrent(scope)
    )
      return;
    // Only the newest started refresh may commit. Threads also receive live
    // events; an older snapshot must not overwrite those while a newer refresh
    // is already in flight. The subscription starts from the snapshot returned
    // here, so a discarded fetch must not supply its cursor.
    const result = mobileThreadRefreshResult({
      fetched: next,
      onScreen: snapRef.current,
      requestGeneration: generation,
      currentGeneration: refreshGeneration.current,
      requestEpoch: epoch,
      currentEpoch: historyEpoch.current,
      targetBotId,
      targetGroupId,
      activeBotId: activeBotId.current,
      activeGroupId: activeGroupId.current,
    });
    if (result.commit) {
      snapshotOrigin.current = scope;
      pendingSave.current = null;
      // Paint fresh messages before flushing the snapshot to disk.
      const preserveHistory = expandedHistoryThread.current === next.threadId;
      const windowCursor =
        pinnedAroundRef.current?.threadId === next.threadId
          ? pinnedAroundRef.current.newerCursor
          : null;
      commitSnap(
        reconcileRefreshedThread(snapRef.current, next, null, preserveHistory, windowCursor)
          .snapshot,
      );
      setShowingSaved(false);
      if (!sideThreadId) writeSavedThread(scope, savedChatTarget(next), next);
    }
    if (isCurrentTarget(targetBotId, targetGroupId)) {
      onRefreshed(sideThreadId ?? targetGroupId ?? targetBotId);
    }
    return result.snapshot ?? undefined;
  }

  const threadJump: ThreadJump = {
    ...history,
    scrollBehavior: scroll.behavior,
    setThreadScrollState: scroll.setState,
    activeBotId,
    activeGroupId,
    setExpandedPeerMarkers,
    showSavedFallback: showSavedFromScope,
    onMissing: () => {
      throw new Error(t`Could not open message`);
    },
  };

  const pendingJump = useRef<AbortController | null>(null);
  function dropPendingJump() {
    pendingJump.current?.abort();
    pendingJump.current = null;
  }
  useEffect(() => dropPendingJump, [botId, groupId, sessionEpoch]);

  /** Opens a message in place of any jump still loading. Aborting `controller` stops this one alone. */
  async function applyMessageJump(
    target: {
      botId?: string;
      groupId?: string;
      messageId: string;
      words?: string;
      onArrive?: () => void;
    },
    controller = new AbortController(),
  ) {
    dropPendingJump();
    pendingJump.current = controller;
    await applyThreadMessageJump(threadJump, { ...target, sideThreadId }, controller.signal);
    // Nothing else loads a chat opened at a message, so a stopped jump gives way to that one again.
    const stopped = controller.signal.aborted && pendingJump.current === controller;
    if (stopped && messageId && !snapRef.current) startMessageJump(messageId);
  }

  function startMessageJump(targetMessageId: string) {
    jumpAnchor.current.begin(targetMessageId);
    void applyMessageJump(
      groupId
        ? { groupId, messageId: targetMessageId }
        : { botId: botId!, messageId: targetMessageId },
    ).catch((err) => {
      setError(errorText(err, t`Could not open message`));
    });
  }

  function showLatest() {
    dropPendingJump();
    showLatestThread(threadJump);
  }

  const liveSubscribed = useThreadLiveSubscription({
    sideThreadId,
    botId,
    chatThreadId,
    groupId,
    foreground,
    focused,
    readOnly,
    sessionEpoch,
    userId,
    messageId,
    historyEpoch,
    jumpGeneration,
    expandedHistoryThread,
    pinnedAroundRef,
    jumpScrollTarget,
    jumpAnchor,
    snapRef,
    terminalRunIds: history.terminalRunIds,
    readVisibleTarget,
    showSavedThread,
    threadContext,
    refresh,
    commitSnap,
    setError,
    refreshMentionBots,
    markReadIfVisible,
  });

  const onNotificationOpenRef = useRef((target: { messageId?: string; spaceId?: string }) => {
    void target;
  });
  onNotificationOpenRef.current = (target) => {
    if (target.spaceId && target.spaceId !== selectedSpaceId()) return;
    if (target.messageId) {
      // Navigation also updates route params; skip the duplicate jump when messageId changes,
      // while still running directly when tapping the same messageId a second time.
      handledNotificationJump.current =
        target.messageId !== messageId
          ? { botId, groupId, messageId: target.messageId, sessionEpoch }
          : null;
      startMessageJump(target.messageId);
      return;
    }
    handledNotificationJump.current = null;
    dropPendingJump();
    jumpGeneration.current += 1;
    jumpAnchor.current.release();
    if (!jumpScrollTarget.current && !expandedHistoryThread.current) {
      void bestEffort("refresh notification-opened thread", refresh());
    }
  };

  // Tapping a notification for the chat already on screen keeps its route key without remounting
  // or firing a focus cycle; jump or refresh directly so the announced message opens immediately.
  useEffect(() => {
    if (!botId && !groupId) return;
    if (sideThreadId) return;
    return onNotificationThreadOpened((target) => {
      if (groupId ? target.groupId !== groupId : target.botId !== botId) return;
      onNotificationOpenRef.current(target);
    });
  }, [botId, groupId]);

  function flushPendingSave() {
    const write = pendingSave.current;
    pendingSave.current = null;
    write?.();
  }

  useEffect(() => flushPendingSave, [botId, groupId]);

  // A save still waiting when the chat is cleared would write the old messages back.
  useEffect(() => {
    if (!botId) return;
    return onConversationCleared((clearedBotId) => {
      if (clearedBotId === botId) pendingSave.current = null;
    });
  }, [botId]);

  // Save the latest messages of the live chat (not a jump or loaded history) once updates settle.
  useEffect(() => {
    if (
      sideThreadId ||
      !snap ||
      showingSaved ||
      jumpScrollTarget.current ||
      pinnedAroundRef.current ||
      expandedHistoryThread.current
    )
      return;
    const target = savedChatTarget({ botId, groupId });
    const latest = snapRef.current;
    if (!latest || savedChatTarget(latest) !== target) return;
    const origin = snapshotOrigin.current;
    if (!origin) return;
    const write = () => writeSavedThread(origin, target, latest);
    pendingSave.current = write;
    // Use a longer debounce while a reply is actively streaming so synchronous disk writes
    // do not stutter the JS thread on every pause, while still checkpointing durable messages.
    const delayMs = latest.run?.status === "running" ? 2_500 : 600;
    const timer = setTimeout(flushPendingSave, delayMs);
    return () => clearTimeout(timer);
  }, [snap, showingSaved, botId, groupId]);

  // The safety snapshot is a gap detector, not the live path: SSE already carries
  // deltas. Stop the timer while the app is backgrounded; the stream effect resumes
  // from its cursor when the app returns.
  useFocusEffect(
    useCallback(() => {
      if (!foreground || (!botId && !groupId)) return;
      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let ticking = false;
      const refreshDelay = () =>
        threadRefreshDelayMs(snap?.run?.status, {
          liveSubscribed: liveSubscribed.current,
          readOnly,
        });
      function schedule() {
        if (!cancelled) timer = setTimeout(() => void tick(), refreshDelay());
      }
      async function tick() {
        if (cancelled || ticking) return;
        ticking = true;
        let failure: unknown;
        try {
          if (!jumpScrollTarget.current && !expandedHistoryThread.current) {
            await refresh().catch((error: unknown) => {
              failure = error;
            });
          }
        } finally {
          ticking = false;
          if (isRetryableError(failure)) schedule();
        }
      }
      schedule();
      return () => {
        cancelled = true;
        if (timer !== undefined) clearTimeout(timer);
      };
    }, [botId, foreground, groupId, readOnly, snap?.run?.status]),
  );

  useEffect(() => {
    if (!botId && !groupId) return;
    // A conversation hit is the thread itself: stay on the live tail, not an older page.
    if (!messageId) {
      handledNotificationJump.current = null;
      const pinned = pinnedAroundRef.current != null || jumpAnchor.current.holds();
      if (pinned) {
        showLatest();
      } else {
        jumpGeneration.current += 1;
        jumpAnchor.current.release();
        jumpScrollTarget.current = null;
      }
      return;
    }
    const handled = handledNotificationJump.current;
    handledNotificationJump.current = null;
    if (
      handled &&
      handled.botId === botId &&
      handled.groupId === groupId &&
      handled.messageId === messageId &&
      handled.sessionEpoch === sessionEpoch
    ) {
      return;
    }
    startMessageJump(messageId);
  }, [botId, groupId, messageId, sessionEpoch]);

  return { isCurrentTarget, refresh, applyMessageJump, showLatest };
}
