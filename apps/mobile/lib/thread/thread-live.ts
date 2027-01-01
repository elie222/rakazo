import {
  abortableDelay,
  createRefreshCoalescer,
  errorStatus,
  isRetryableError,
  isRunTerminalEvent,
  messageUnreadFor,
  needsThreadSnapshotAfterEvent,
  reconnectDelayMs,
  reduceThreadSnapshot,
  rememberTerminalRun,
  requestDeadline,
  retryDelayMs,
  shownBotThreadId,
  spaceAvailabilityGeneration,
  waitForSpaceChange,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { RefObject } from "react";
import { useEffect, useRef } from "react";
import type { ApiRequestContext } from "../api/api";
import { rpc } from "../api/api";
import { subscribeThread } from "../api/api-live";
import type { MobileSnapshot } from "../api/mobile-types";
import { currentSessionGeneration } from "../api/session";
import { errorText } from "../api/user-error";
import { getHapticsEnabled, hapticSuccess } from "../native/haptics";
import { noteRunCompleted } from "../platform/store-review";
import type { ThreadJumpAnchor } from "./thread-jump";
import type { PinnedThreadWindow } from "./thread-window";

type FeedbackBoundary = {
  cursor: number | null;
  pending: Map<string, number>;
  ready: Promise<number | null>;
};

const FEEDBACK_HEAD_BUDGET_MS = 250;

/**
 * Streams the chat's live events while the app is in the foreground. Returning to the same chat
 * resumes from the last applied event, so pinned and expanded windows catch up without a gap;
 * another chat or session starts fresh. Returns whether the stream is connected right now.
 */
export function useThreadLiveSubscription({
  botId,
  sideThreadId,
  chatThreadId,
  groupId,
  foreground,
  focused = false,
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
  terminalRunIds,
  readVisibleTarget,
  showSavedThread,
  threadContext,
  refresh,
  commitSnap,
  setError,
  refreshMentionBots,
  markReadIfVisible,
}: {
  botId?: string;
  sideThreadId?: string;
  /** The bot's chat for this person: a new one, after a switch to or from private chats, starts over. */
  chatThreadId?: string;
  groupId?: string;
  foreground: boolean;
  focused?: boolean;
  readOnly: boolean;
  sessionEpoch: number;
  /** The signed-in person: another member's message is new to them, their own is not. */
  userId: string;
  /** A pending search jump, which loads its own page instead of the latest one. */
  messageId?: string;
  historyEpoch: RefObject<number>;
  jumpGeneration?: RefObject<number>;
  expandedHistoryThread: RefObject<string | null>;
  pinnedAroundRef: RefObject<PinnedThreadWindow | null>;
  jumpScrollTarget: RefObject<string | null>;
  jumpAnchor: RefObject<ThreadJumpAnchor>;
  snapRef: RefObject<MobileSnapshot | null>;
  terminalRunIds: RefObject<Set<string>>;
  readVisibleTarget: RefObject<string | null>;
  showSavedThread: (signal: AbortSignal) => void | Promise<void>;
  threadContext?: () => Promise<ApiRequestContext>;
  refresh: () => Promise<MobileSnapshot | undefined>;
  commitSnap: (next: MobileSnapshot | null) => void;
  setError: (error: string | null) => void;
  refreshMentionBots: () => Promise<unknown>;
  markReadIfVisible: () => void;
}): RefObject<boolean> {
  const liveSubscribed = useRef(false);
  const liveCursor = useRef<number | null>(null);
  const liveProjectionFloor = useRef(-1);
  const liveSubscriptionGeneration = useRef(0);
  const completedRuns = useRef(new Set<string>());
  const feedbackBoundary = useRef<FeedbackBoundary | null>(null);
  const visible = useRef(false);
  visible.current = foreground && focused;
  // A bot opened from another Space learns its thread ID late. The chat starts over when a known ID
  // changes, or when a late one is not the thread that loaded.
  const latest = { botId, groupId, sessionEpoch, threadId: chatThreadId, late: !chatThreadId };
  const openChat = useRef(latest);
  const opened = openChat.current;
  const threadId = opened.late
    ? shownBotThreadId(botId, snapRef.current, opened.threadId)
    : opened.threadId;
  const chat =
    opened.botId !== botId ||
    opened.groupId !== groupId ||
    opened.sessionEpoch !== sessionEpoch ||
    (chatThreadId && threadId && chatThreadId !== threadId)
      ? latest
      : opened;

  useEffect(() => {
    if (openChat.current !== chat && jumpGeneration) jumpGeneration.current += 1;
    openChat.current = chat;
    liveCursor.current = null;
    liveProjectionFloor.current = -1;
    completedRuns.current.clear();
  }, [chat]);

  useEffect(() => {
    if (!chatThreadId) return;
    chat.threadId = chatThreadId;
    if (snapRef.current?.threadId === chatThreadId) chat.late = false;
  });

  useEffect(() => {
    feedbackBoundary.current = null;
    if ((!botId && !groupId) || !foreground || !focused || readOnly || !getHapticsEnabled()) return;
    const abort = new AbortController();
    const generation = currentSessionGeneration();
    let settleFirst!: (cursor: number | null) => void;
    const boundary: FeedbackBoundary = {
      cursor: null,
      pending: new Map(),
      ready: new Promise((resolve) => {
        settleFirst = resolve;
      }),
    };
    feedbackBoundary.current = boundary;
    const current = () =>
      !abort.signal.aborted &&
      generation === currentSessionGeneration() &&
      feedbackBoundary.current === boundary &&
      visible.current;
    void (async () => {
      let backoff = 250;
      let firstAttempt = true;
      while (current() && getHapticsEnabled()) {
        const seen = spaceAvailabilityGeneration();
        let failure: unknown;
        // The feedback budget is a local cancellation, independent of server reachability.
        const deadline = firstAttempt
          ? requestDeadline(FEEDBACK_HEAD_BUDGET_MS, "Feedback baseline timed out", abort.signal)
          : undefined;
        try {
          const head = await rpc(
            "threads/head",
            groupId ? { groupId } : { botId: botId!, sideThreadId },
            {
              signal: deadline?.signal ?? abort.signal,
              requestContext: threadContext && (await threadContext()),
            },
          );
          if (!current()) return;
          boundary.cursor = head.cursor;
          for (const seq of boundary.pending.values()) {
            if (seq > head.cursor) hapticSuccess();
          }
          boundary.pending.clear();
          return;
        } catch (error) {
          failure = error;
          boundary.pending.clear();
        } finally {
          deadline?.dispose();
          if (firstAttempt) settleFirst(boundary.cursor);
          firstAttempt = false;
        }
        if (!current()) break;
        const resume = waitForSpaceChange(failure, seen, abort.signal);
        if (resume) {
          await resume;
          continue;
        }
        if (!isRetryableError(failure)) break;
        await abortableDelay(retryDelayMs(failure, backoff), abort.signal);
        backoff = Math.min(backoff * 2, 5_000);
      }
      boundary.pending.clear();
      if (feedbackBoundary.current === boundary) feedbackBoundary.current = null;
    })();
    return () => {
      abort.abort();
      settleFirst(null);
      boundary.pending.clear();
      if (feedbackBoundary.current === boundary) feedbackBoundary.current = null;
    };
  }, [chat, foreground, focused, readOnly]);

  useEffect(() => {
    // Resume the same chat from its applied cursor so pinned and expanded windows catch up.
    if ((!botId && !groupId) || !foreground) return;
    // Invalidate pending history loads while retaining pages already loaded for this chat.
    historyEpoch.current += 1;
    const abort = new AbortController();
    const subscriptionGeneration = ++liveSubscriptionGeneration.current;
    const sessionGeneration = currentSessionGeneration();
    // Guards are checked when the queued read starts, not when it was requested.
    const snapshotRefresh = createRefreshCoalescer(async () => {
      if (
        sessionGeneration === currentSessionGeneration() &&
        !jumpScrollTarget.current &&
        !expandedHistoryThread.current
      ) {
        await refresh();
      }
    });
    liveSubscribed.current = false;
    let progressFrame: number | null = null;
    const savedReady = showSavedThread(abort.signal);
    void (async () => {
      // Pending search jumps load the around-page separately; avoid replacing it with latest.
      const resuming = liveCursor.current !== null;
      let next: { cursor?: number | null } | undefined;
      // A resume can race the opening refusal. A healthy stream will never
      // retry the missing snapshot, so wait here before subscribing.
      while (
        !resuming &&
        !abort.signal.aborted &&
        sessionGeneration === currentSessionGeneration()
      ) {
        const seen = spaceAvailabilityGeneration();
        try {
          next = messageId
            ? await rpc("threads/get", groupId ? { groupId } : { botId: botId!, sideThreadId }, {
                requestContext: threadContext && (await threadContext()),
              })
            : await refresh();
          break;
        } catch (error) {
          if (abort.signal.aborted || sessionGeneration !== currentSessionGeneration()) return;
          const resume = waitForSpaceChange(error, seen, abort.signal);
          if (!resume) {
            setError(errorText(error));
            break;
          }
          await resume;
        }
      }
      if (abort.signal.aborted || readOnly || sessionGeneration !== currentSessionGeneration())
        return;
      // A failed/empty opening fetch leaves no head cursor. Wait for the saved copy to commit
      // (its scope read can lag the fast-failing fetch), then resume from its event cursor
      // instead of -1, which would replay the whole history (#8448).
      if (!resuming && next?.cursor == null) await savedReady;
      if (abort.signal.aborted || readOnly) return;
      let cursor = liveCursor.current ?? next?.cursor ?? snapRef.current?.cursor ?? -1;
      if (!resuming) liveProjectionFloor.current = next?.cursor ?? -1;
      let projectionFloor = liveProjectionFloor.current;
      if (!resuming) {
        const boundary = feedbackBoundary.current;
        if (boundary) {
          const floor =
            boundary.cursor ??
            (await Promise.race([
              boundary.ready,
              abortableDelay(FEEDBACK_HEAD_BUDGET_MS, abort.signal).then(() => null),
            ]));
          if (abort.signal.aborted || sessionGeneration !== currentSessionGeneration()) return;
          if (feedbackBoundary.current === boundary && floor !== null)
            cursor = Math.min(cursor, floor);
        }
      }
      liveCursor.current = cursor;
      let retryMs = 250;
      while (!abort.signal.aborted && sessionGeneration === currentSessionGeneration()) {
        const seen = spaceAvailabilityGeneration();
        let failure: unknown;
        try {
          const context = threadContext && (await threadContext());
          if (abort.signal.aborted || sessionGeneration !== currentSessionGeneration()) return;
          liveSubscribed.current = true;
          await subscribeThread(
            groupId ? { groupId } : { botId: botId!, sideThreadId },
            cursor,
            (event) => {
              if (abort.signal.aborted || sessionGeneration !== currentSessionGeneration()) return;
              const newEvent = (event.seq ?? -1) > cursor;
              cursor = Math.max(cursor, event.seq ?? -1);
              retryMs = 250;
              liveCursor.current = cursor;
              rememberTerminalRun(terminalRunIds.current, event);
              if (
                event.type === "run.completed" &&
                event.runId &&
                !completedRuns.current.has(event.runId)
              ) {
                completedRuns.current.add(event.runId);
                if (newEvent && visible.current && (event.seq ?? -1) > projectionFloor) {
                  noteRunCompleted();
                }
                const boundary = feedbackBoundary.current;
                if (newEvent && visible.current && boundary) {
                  if (boundary.cursor === null) {
                    boundary.pending.set(event.runId, event.seq ?? -1);
                  } else if ((event.seq ?? -1) > boundary.cursor) {
                    hapticSuccess();
                  }
                }
              }
              const shouldProject = (event.seq ?? -1) > projectionFloor;
              if (!shouldProject && !newEvent) return;
              if (shouldProject) {
                if (event.type === "thread.cleared") {
                  expandedHistoryThread.current = null;
                  pinnedAroundRef.current = null;
                  jumpScrollTarget.current = null;
                  jumpAnchor.current.release();
                  historyEpoch.current += 1;
                  if (jumpGeneration) jumpGeneration.current += 1;
                }
                const previous = snapRef.current;
                const reduced = reduceThreadSnapshot(previous, event);
                if (reduced !== previous) {
                  if (
                    event.type === "thread.progress" &&
                    typeof requestAnimationFrame === "function"
                  ) {
                    snapRef.current = reduced;
                    if (progressFrame === null) {
                      progressFrame = requestAnimationFrame(() => {
                        progressFrame = null;
                        if (snapRef.current) commitSnap(snapRef.current);
                      });
                    }
                  } else {
                    if (progressFrame !== null && typeof cancelAnimationFrame === "function") {
                      cancelAnimationFrame(progressFrame);
                      progressFrame = null;
                    }
                    commitSnap(reduced);
                  }
                }
              }
              if (event.type === "bot.updated") {
                void refreshMentionBots();
              }
              if (
                event.type === "thread.message.created" &&
                messageUnreadFor(event.payload ?? {}, userId)
              ) {
                readVisibleTarget.current = null;
                markReadIfVisible();
              }
              if (isRunTerminalEvent(event)) {
                void refreshMentionBots();
              }
              if (shouldProject && needsThreadSnapshotAfterEvent(event)) {
                // Reconcile run ownership for ask cards first seen through live events.
                void bestEffort("refresh thread snapshot", snapshotRefresh.invalidate());
              }
            },
            abort.signal,
            context,
          );
        } catch (error) {
          // A full refresh reconciles visible state; the event cursor still resumes without gaps.
          failure = error;
        } finally {
          if (liveSubscriptionGeneration.current === subscriptionGeneration) {
            liveSubscribed.current = false;
          }
        }
        // A 4xx other than 408/429 is the server's answer; reconnecting only polls it.
        const paused = waitForSpaceChange(failure, seen, abort.signal);
        if (paused) {
          await paused;
        } else {
          if (abort.signal.aborted || !isRetryableError(failure)) break;
          // A deploy can close every client's stream at once.
          if (errorStatus(failure) === undefined) {
            await abortableDelay(reconnectDelayMs(failure), abort.signal);
          }
        }
        if (abort.signal.aborted || sessionGeneration !== currentSessionGeneration()) break;
        let refreshFailure: unknown;
        // The opening snapshot may also have been refused. A live stream alone
        // cannot restore a missing transcript when no new events arrive.
        while (!jumpScrollTarget.current && !expandedHistoryThread.current) {
          const beforeRefresh = spaceAvailabilityGeneration();
          try {
            const snapshot = await refresh();
            if (abort.signal.aborted || sessionGeneration !== currentSessionGeneration()) return;
            if (cursor < 0 && snapshot?.cursor != null) {
              cursor = snapshot.cursor;
              liveCursor.current = cursor;
              projectionFloor = cursor;
              liveProjectionFloor.current = cursor;
            }
            break;
          } catch (error) {
            const resume = waitForSpaceChange(error, beforeRefresh, abort.signal);
            if (!resume) {
              refreshFailure = error;
              break;
            }
            await resume;
            if (abort.signal.aborted || sessionGeneration !== currentSessionGeneration()) return;
          }
        }
        if (!isRetryableError(refreshFailure)) break;
        if (paused && !refreshFailure) continue;
        // Wait as long as either request was asked to (a 429's Retry-After).
        const delay = Math.max(
          retryDelayMs(failure, retryMs),
          retryDelayMs(refreshFailure, retryMs),
        );
        await abortableDelay(delay, abort.signal);
        retryMs = Math.min(retryMs * 2, 5_000);
      }
    })();
    return () => {
      if (progressFrame !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(progressFrame);
        progressFrame = null;
        if (snapRef.current) commitSnap(snapRef.current);
      }
      liveSubscribed.current = false;
      snapshotRefresh.dispose();
      abort.abort();
    };
  }, [chat, foreground, readOnly, markReadIfVisible, refreshMentionBots, userId]);

  return liveSubscribed;
}
