import { useLingui } from "@lingui/react/macro";
import {
  hasTakeoverWithoutKnownOwner,
  isRetryableError,
  reconcileRefreshedThread,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useFocusEffect } from "expo-router";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useCallback, useEffect, useRef } from "react";
import { rpc, selectedSpaceId } from "../api/api";
import type { MobileSnapshot } from "../api/mobile-types";
import { mobileThreadRefreshResult } from "../api/mobile-types";
import { currentSessionGeneration } from "../api/session";
import { errorText } from "../api/user-error";
import { isVerifiedScopeCurrent } from "../api/verified-scope";
import type { SavedChatsScope } from "../inbox/saved-chats";
import {
  currentSavedChatsScope,
  liveSavedChatsScope,
  readSavedThread,
  savedChatsScope,
  savedChatTarget,
  writeSavedThread,
} from "../inbox/saved-chats";
import { onConversationCleared } from "./conversation-cleared";
import { threadRefreshDelayMs } from "./refresh";
import type { ThreadListScroll } from "./scroll/thread-list-scroll";
import type { ThreadHistory } from "./thread-history";
import { useThreadLiveSubscription } from "./thread-live";
import type { ThreadJump } from "./thread-window";
import { applyThreadMessageJump, showLatestThread } from "./thread-window";

/**
 * Whether the chat on screen still waits on a takeover whose owner read is owed: the snapshot
 * belongs to this chat, and a waiting run has no named owner among the runs still owed the read.
 */
export function isTakeoverOwnerUnknown(
  snap: MobileSnapshot | null,
  target: { botId?: string; groupId?: string },
  ownerReadsOwed: ReadonlySet<string>,
): boolean {
  return Boolean(
    snap &&
      (target.groupId ? snap.groupId === target.groupId : snap.botId === target.botId) &&
      ownerReadsOwed.size > 0 &&
      hasTakeoverWithoutKnownOwner(snap, ownerReadsOwed),
  );
}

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
    refreshGeneration,
    pinnedAroundRef,
    jumpScrollTarget,
    jumpAnchor,
  } = history;

  function isCurrentTarget(targetBotId: string | undefined, targetGroupId: string | undefined) {
    return activeBotId.current === targetBotId && activeGroupId.current === targetGroupId;
  }

  // Runs of this chat whose takeover request named no owner and whose snapshot read has
  // not answered yet. A committed read clears the set: the server's word stands whether
  // it named the owner or not, so an older server that leaves the field out stops the
  // asking here instead of re-reading while earlier history stays open.
  const ownerReadsOwed = useRef(new Set<string>());
  // A waiting takeover still owes its owner read, and the chat on screen is this one,
  // so live re-reads run even with earlier history open.
  const takeoverOwnerUnknown = () =>
    isTakeoverOwnerUnknown(snapRef.current, { botId, groupId }, ownerReadsOwed.current);

  // An owed owner read belongs to the chat that asked for it; declared before the
  // subscription effect so a switched-away chat's runs never carry over.
  useEffect(() => {
    ownerReadsOwed.current.clear();
  }, [botId, groupId]);

  /** Shows the chat's saved copy until live data for it arrives; never under a search jump. */
  function showSavedThread(signal: AbortSignal) {
    const target = savedChatTarget({ botId, groupId });
    // Another chat's messages must never stay on screen under this chat's name.
    if (snapRef.current && savedChatTarget(snapRef.current) !== target) {
      commitSnap(null);
      setShowingSaved(false);
    }
    const show = (scope: SavedChatsScope) => {
      const onScreen = snapRef.current;
      if (messageId || (onScreen && savedChatTarget(onScreen) === target)) return;
      const saved = readSavedThread(scope, target);
      if (!saved) return;
      snapshotOrigin.current = scope;
      commitSnap(saved);
      setShowingSaved(true);
    };
    // A Space whose scope this session already read shows the copy at once, without waiting
    // on the keychain reads that find the scope.
    const known = currentSavedChatsScope();
    if (known) {
      show(known);
      return;
    }
    void savedChatsScope().then((scope) => {
      if (!signal.aborted && scope) show(scope);
    });
  }

  // Every refresh reports its outcome through the subscription's handler unless a caller
  // passes its own, so a send-triggered read that lands stale still queues the takeover
  // re-read a superseded one owed.
  async function refresh(onOutcome = onRefreshOutcome) {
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
      targetGroupId ? { groupId: targetGroupId } : { botId: targetBotId! },
    );
    if (
      origin.sessionGeneration !== currentSessionGeneration() ||
      origin.selectionId !== selectedSpaceId()
    ) {
      onOutcome("skipped");
      return;
    }
    const scope = await liveSavedChatsScope();
    if (
      !scope ||
      scope.sessionGeneration !== origin.sessionGeneration ||
      scope.selectionId !== origin.selectionId ||
      !isVerifiedScopeCurrent(scope)
    ) {
      onOutcome("skipped");
      return;
    }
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
    onOutcome(result.outcome);
    if (result.commit) {
      // The fresh snapshot answers every owner read this chat still owes.
      ownerReadsOwed.current.clear();
      snapshotOrigin.current = scope;
      pendingSave.current = null;
      writeSavedThread(scope, savedChatTarget(next), next);
      // A refresh at the cursor already applied keeps a waiting_takeover its events set. The
      // computer screen loads its own status, so the thread's copy is not reconciled here.
      const preserveHistory = expandedHistoryThread.current === next.threadId;
      commitSnap(reconcileRefreshedThread(snapRef.current, next, null, preserveHistory).snapshot);
      setShowingSaved(false);
    }
    if (isCurrentTarget(targetBotId, targetGroupId)) {
      onRefreshed(targetGroupId ?? targetBotId);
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
  };

  function applyMessageJump(target: { botId?: string; groupId?: string; messageId: string }) {
    return applyThreadMessageJump(threadJump, target);
  }

  function showLatest() {
    showLatestThread(threadJump);
    // The jump's guard skipped snapshot refreshes while it was active and the
    // coalescer does not hold the request, so re-ask an owed owner read here:
    // no later trigger may come if the stream stays quiet.
    if (takeoverOwnerUnknown()) void bestEffort("refresh thread snapshot", refresh());
  }

  const { liveSubscribed, onRefreshOutcome } = useThreadLiveSubscription({
    botId,
    groupId,
    foreground,
    focused,
    readOnly,
    sessionEpoch,
    userId,
    messageId,
    historyEpoch,
    expandedHistoryThread,
    pinnedAroundRef,
    jumpScrollTarget,
    jumpAnchor,
    snapRef,
    terminalRunIds: history.terminalRunIds,
    readVisibleTarget,
    showSavedThread,
    refresh,
    commitSnap,
    setError,
    refreshMentionBots,
    markReadIfVisible,
    ownerReadsOwed,
    takeoverOwnerUnknown,
  });

  useEffect(() => () => pendingSave.current?.(), [botId, groupId]);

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
    const timer = setTimeout(() => {
      pendingSave.current?.();
      pendingSave.current = null;
    }, 600);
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
      const pinned = pinnedAroundRef.current != null || jumpAnchor.current.holds();
      jumpAnchor.current.release();
      jumpScrollTarget.current = null;
      pinnedAroundRef.current = null;
      if (pinned) {
        expandedHistoryThread.current = null;
        commitSnap(snapRef.current);
      }
      // Leaving the search hit ends the same jump guard as rejoining the live
      // thread, so an owed owner read it skipped is re-asked here too.
      if (takeoverOwnerUnknown()) void bestEffort("refresh thread snapshot", refresh());
      return;
    }
    jumpAnchor.current.begin(messageId);
    void applyMessageJump(groupId ? { groupId, messageId } : { botId: botId!, messageId }).catch(
      (err) => {
        setError(errorText(err, t`Could not open message`));
      },
    );
  }, [botId, groupId, messageId, sessionEpoch]);

  return { isCurrentTarget, refresh, applyMessageJump, showLatest };
}
