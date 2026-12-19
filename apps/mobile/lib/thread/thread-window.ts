import type { ThreadScrollState } from "@rakazo/core";
import {
  foldPeerReplies,
  isRetryableError,
  jumpTargetId,
  leaveThreadWindow,
  openThreadWindow,
  peerExchangeLines,
  projectBotMentions,
  reconcileRefreshedThread,
  spaceAvailabilityGeneration,
  threadWindowMessages,
  waitForSpaceChange,
} from "@rakazo/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { captureApiRequestContext, rpc } from "../api/api";
import type { MobileMessage, MobileSnapshot } from "../api/mobile-types";
import { isVerifiedScopeCurrent } from "../api/verified-scope";
import type { SavedChatsScope } from "../inbox/saved-chats";
import { liveSavedChatsScope } from "../inbox/saved-chats";
import type { ThreadScrollBehavior } from "./scroll/thread-scroll";
import type { ThreadJumpAnchor } from "./thread-jump";

/** The page a search jump pinned the chat to, until it rejoins the live thread. */
export type PinnedThreadWindow = {
  botId?: string;
  groupId?: string;
  messageId: string;
  threadId: string;
  newerCursor: number | null;
  coveredThroughSeq?: number;
  probeSeq?: number;
  /** Monotonic jump occurrence so re-jumping to the same message gets a fresh row layout. */
  jumpId?: number;
};

/** The chat screen's state that places it on a pinned page or on the live thread. */
export type ThreadWindow = {
  pinnedAroundRef: RefObject<PinnedThreadWindow | null>;
  jumpScrollTarget: RefObject<string | null>;
  jumpAnchor: RefObject<ThreadJumpAnchor>;
  jumpGeneration?: RefObject<number>;
  joinPinnedAfterLayout: RefObject<number | null>;
  expandedHistoryThread: RefObject<string | null>;
  scrollBehavior: RefObject<ThreadScrollBehavior>;
  snapRef: RefObject<MobileSnapshot | null>;
  setThreadScrollState: (state: ThreadScrollState) => void;
  commitSnap: (next: MobileSnapshot | null) => void;
};

export type ThreadJump = ThreadWindow & {
  jumpGeneration: RefObject<number>;
  activeBotId: RefObject<string | undefined>;
  activeGroupId: RefObject<string | undefined>;
  newerLoadFailed: RefObject<boolean>;
  pinnedScrollMetrics: RefObject<{ offset: number; viewport: number; content: number }>;
  snapshotOrigin: RefObject<SavedChatsScope | null>;
  setExpandedPeerMarkers: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setShowingSaved: (showing: boolean) => void;
  /** Shows the saved copy on disk when a jump fails on an otherwise blank chat. */
  showSavedFallback?: (scope: SavedChatsScope) => void;
};

/** Leaves a pinned page for the live thread, which mounts at the latest message. */
export function showLatestThread(thread: ThreadWindow) {
  const pinned = thread.pinnedAroundRef.current;
  if (thread.jumpGeneration) thread.jumpGeneration.current += 1;
  thread.pinnedAroundRef.current = null;
  thread.joinPinnedAfterLayout.current = null;
  thread.jumpScrollTarget.current = null;
  thread.jumpAnchor.current.release();
  thread.expandedHistoryThread.current = null;
  thread.scrollBehavior.current.jumpToLatest();
  // Clearing the pinned refs must render even when the snapshot and scroll flags are unchanged.
  thread.setThreadScrollState(thread.scrollBehavior.current.state());
  const snap = thread.snapRef.current;
  thread.commitSnap(snap && pinned ? leaveThreadWindow(snap, pinned.newerCursor) : snap);
}

/** Opens the page around a message and pins the chat to it. */
export async function applyThreadMessageJump(
  jump: ThreadJump,
  target: { botId?: string; groupId?: string; messageId: string },
  signal: AbortSignal,
): Promise<boolean> {
  const threadTarget = target.groupId ? { groupId: target.groupId } : { botId: target.botId! };
  jump.jumpGeneration.current += 1;
  const jumpId = jump.jumpGeneration.current;
  const isCurrent = () =>
    !signal.aborted &&
    jumpId === jump.jumpGeneration.current &&
    (!target.groupId || jump.activeGroupId.current === target.groupId) &&
    (!target.botId || jump.activeBotId.current === target.botId);
  let scope: SavedChatsScope | null;
  try {
    scope = await liveSavedChatsScope(signal);
  } catch (err) {
    if (!isCurrent()) return false;
    jump.jumpAnchor.current.release();
    throw err;
  }
  if (!isCurrent()) return false;
  if (!scope || !isVerifiedScopeCurrent(scope)) {
    jump.jumpAnchor.current.release();
    return false;
  }
  // Reload the head and the requested window together after a pause so
  // a notification or search hit can still open at the original message.
  const load = () => {
    const options = captureApiRequestContext(scope.spaceId).then((requestContext) => ({
      signal,
      requestContext,
    }));
    return Promise.allSettled([
      options.then((context) => rpc("threads/get", threadTarget, context)),
      options.then((context) =>
        rpc(
          "threads/messages",
          {
            ...threadTarget,
            around: { messageId: target.messageId },
          },
          context,
        ),
      ),
    ]);
  };
  let seen = spaceAvailabilityGeneration();
  let [snapResult, pageResult] = await load();
  while (isCurrent() && isVerifiedScopeCurrent(scope)) {
    const resume =
      (pageResult.status === "rejected"
        ? waitForSpaceChange(pageResult.reason, seen, signal)
        : undefined) ??
      (snapResult.status === "rejected" &&
      (pageResult.status === "fulfilled" || isRetryableError(pageResult.reason))
        ? waitForSpaceChange(snapResult.reason, seen, signal)
        : undefined);
    if (!resume) break;
    await resume;
    if (!isCurrent() || !isVerifiedScopeCurrent(scope)) return false;
    seen = spaceAvailabilityGeneration();
    [snapResult, pageResult] = await load();
  }
  // The generation check drops a jump superseded by a newer tap, a thread-only open, a clear,
  // or a chat switch — including failures, so stale errors never overwrite a newer jump.
  if (!isCurrent() || !isVerifiedScopeCurrent(scope)) return false;
  const currentLive =
    jump.snapRef.current && jump.pinnedAroundRef.current
      ? leaveThreadWindow(jump.snapRef.current, jump.pinnedAroundRef.current.newerCursor)
      : jump.snapRef.current;
  if (snapResult.status === "rejected" || pageResult.status === "rejected") {
    jump.jumpAnchor.current.release();
    if (snapResult.status === "fulfilled") {
      jump.expandedHistoryThread.current = null;
      jump.pinnedAroundRef.current = null;
      jump.jumpScrollTarget.current = null;
      jump.newerLoadFailed.current = false;
      jump.joinPinnedAfterLayout.current = null;
      jump.setThreadScrollState(jump.scrollBehavior.current.state());
      jump.snapshotOrigin.current = scope;
      jump.commitSnap(reconcileRefreshedThread(currentLive, snapResult.value, null).snapshot);
      jump.setShowingSaved(false);
      throw pageResult.status === "rejected"
        ? pageResult.reason
        : new Error("Could not open message");
    }
    if (!jump.pinnedAroundRef.current) jump.jumpScrollTarget.current = null;
    jump.showSavedFallback?.(scope);
    throw pageResult.status === "rejected" ? pageResult.reason : snapResult.reason;
  }
  const snap = reconcileRefreshedThread(currentLive, snapResult.value, null).snapshot;
  const page = pageResult.value;
  // A relay's dropped marker lands on its "Messaged X" receipt, and a folded child_bot
  // announcement lands on the reply that absorbed it.
  const transcript = foldPeerReplies(page.messages, { includePeerReceipts: true });
  const receiptId = jumpTargetId(transcript, target.messageId);
  const mentionView = projectBotMentions(transcript.messages);
  const mentionId = mentionView.foldedInto.get(receiptId) ?? receiptId;
  const messageId =
    peerExchangeLines({ ...transcript, messages: mentionView.visibleMessages }).lineOf.get(
      mentionId,
    ) ?? mentionId;
  const targetInPage =
    page.threadId === snap.threadId && page.messages.some((message) => message.id === messageId);
  const opened = targetInPage ? openThreadWindow<MobileMessage, MobileSnapshot>(snap, page) : null;
  const landedWindow =
    opened &&
    threadWindowMessages(opened.snapshot.messages, opened.newerCursor).some(
      (message) => message.id === messageId,
    )
      ? opened
      : null;
  jump.expandedHistoryThread.current = landedWindow ? page.threadId : null;
  jump.pinnedAroundRef.current = landedWindow
    ? {
        ...threadTarget,
        messageId,
        threadId: page.threadId,
        newerCursor: landedWindow.newerCursor,
        jumpId,
      }
    : null;
  jump.jumpAnchor.current.begin(landedWindow ? messageId : null);
  jump.jumpScrollTarget.current = landedWindow ? messageId : null;
  jump.newerLoadFailed.current = false;
  jump.joinPinnedAfterLayout.current = null;
  jump.pinnedScrollMetrics.current = { offset: 0, viewport: 0, content: 0 };
  // Publish the jump refs even when the opened snapshot is already visible.
  jump.setThreadScrollState(jump.scrollBehavior.current.state());
  jump.snapshotOrigin.current = scope;
  const next = landedWindow?.snapshot ?? snap;
  // A reply folded under its peer marker is only drawn once the marker is expanded.
  const markerId = landedWindow
    ? foldPeerReplies(next.messages, { includePeerReceipts: true }).markerOf.get(messageId)
    : undefined;
  if (markerId) {
    jump.setExpandedPeerMarkers((expanded) =>
      expanded.has(markerId) ? expanded : new Set(expanded).add(markerId),
    );
  }
  jump.commitSnap(next);
  jump.setShowingSaved(false);
  return landedWindow !== null;
}

/** Provider recovery belongs to the live end; a page with newer messages still to load hides it. */
export function liveEndRunError<T>(runError: T | null, pinnedNewerCursor: number | null): T | null {
  return pinnedNewerCursor === null ? runError : null;
}
