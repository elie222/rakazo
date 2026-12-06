import type { UnreadJumpOutcome } from "@rakazo/core";
import {
  foldPeerReplies,
  jumpTargetId,
  mergeLiveTailIntoWindow,
  openThreadWindow,
  peerExchangeLines,
} from "@rakazo/core";
import { rpc } from "../api/api";
import { isVerifiedScopeCurrent } from "../api/verified-scope";
import { liveSavedChatsScope } from "../inbox/saved-chats";
import type {
  PinnedThreadWindow,
  ThreadJump,
  ThreadUnreadJumpDeps,
  ThreadUnreadJumpTarget,
  ThreadWindow,
} from "./thread-unread-jump";
import {
  jumpToLoadedThreadMessage,
  runThreadUnreadJump,
  showLatestThread,
} from "./thread-unread-jump";

export type {
  PinnedThreadWindow,
  ThreadJump,
  ThreadUnreadJumpDeps,
  ThreadUnreadJumpTarget,
  ThreadWindow,
  UnreadJumpOutcome,
};
export { jumpToLoadedThreadMessage, runThreadUnreadJump, showLatestThread };

const defaultUnreadJumpDeps: ThreadUnreadJumpDeps = {
  getLiveScope: liveSavedChatsScope,
  isScopeCurrent: isVerifiedScopeCurrent,
  fetchSnapshot: (target) => rpc("threads/get", target),
  fetchAround: (target, seq) => rpc("threads/messages", { ...target, around: { seq } }),
};

/** Opens the page around a message and pins the chat to it. */
export async function applyThreadMessageJump(
  jump: ThreadJump,
  target: { botId?: string; groupId?: string; messageId: string },
) {
  const threadTarget = target.groupId ? { groupId: target.groupId } : { botId: target.botId! };
  const epoch = jump.historyEpoch.current;
  jump.jumpGeneration.current += 1;
  if (jump.unreadJumpProgress) jump.unreadJumpProgress.current = null;
  const jumpId = jump.jumpGeneration.current;
  const scope = await liveSavedChatsScope();
  if (!scope || !isVerifiedScopeCurrent(scope)) return;
  const [snap, page] = await Promise.all([
    rpc("threads/get", threadTarget),
    rpc("threads/messages", {
      ...threadTarget,
      around: { messageId: target.messageId },
    }),
  ]);
  // The epoch check drops a jump that raced a conversation clear (or a bot switch); the
  // generation check drops an older same-thread jump that finished after a newer one.
  if (
    epoch !== jump.historyEpoch.current ||
    jumpId !== jump.jumpGeneration.current ||
    !isVerifiedScopeCurrent(scope)
  )
    return;
  if (target.groupId && jump.activeGroupId.current !== target.groupId) return;
  if (target.botId && jump.activeBotId.current !== target.botId) return;
  // A relay's dropped marker (e.g. a search hit) lands on its "Messaged X" receipt.
  const transcript = foldPeerReplies(page.messages, { includePeerReceipts: true });
  const receiptId = jumpTargetId(transcript, target.messageId);
  const messageId = peerExchangeLines(transcript).lineOf.get(receiptId) ?? receiptId;
  const targetInPage = page.messages.some((message) => message.id === messageId);
  const opened = targetInPage
    ? mergeLiveTailIntoWindow(openThreadWindow(snap, page), jump.snapRef.current)
    : null;
  jump.expandedHistoryThread.current = targetInPage ? page.threadId : null;
  jump.pinnedAroundRef.current = opened
    ? {
        ...threadTarget,
        messageId,
        threadId: page.threadId,
        newerCursor: opened.newerCursor,
        coveredThroughSeq: page.coveredThroughSeq ?? undefined,
      }
    : null;
  jump.jumpAnchor.current.begin(targetInPage ? messageId : null);
  jump.jumpScrollTarget.current = targetInPage ? messageId : null;
  jump.newerLoadFailed.current = false;
  jump.joinPinnedAfterLayout.current = null;
  jump.pinnedScrollMetrics.current = { offset: 0, viewport: 0, content: 0 };
  // Publish the jump refs even when the opened snapshot is already visible.
  jump.setThreadScrollState(jump.scrollBehavior.current.state());
  jump.snapshotOrigin.current = scope;
  const next = opened?.snapshot ?? snap;
  // A reply folded under its peer marker is only drawn once the marker is expanded.
  const markerId = targetInPage
    ? foldPeerReplies(next.messages, { includePeerReceipts: true }).markerOf.get(messageId)
    : undefined;
  if (markerId) {
    jump.setExpandedPeerMarkers((expanded) =>
      expanded.has(markerId) ? expanded : new Set(expanded).add(markerId),
    );
  }
  jump.commitSnap(next);
  jump.setShowingSaved(false);
}

/**
 * Opens the page around the first unread message after `readSeq` (probing forward across hidden or
 * self-authored runs when needed) and pins the chat to it. Returns `"empty"` when no visible
 * message after `readSeq` exists, `"exhausted"` when probing paused at `maxProbes` with saved
 * progress, or `"aborted"` when the jump became stale.
 */
export function applyThreadUnreadJump(
  jump: ThreadJump,
  target: ThreadUnreadJumpTarget,
): Promise<UnreadJumpOutcome> {
  return runThreadUnreadJump(jump, target, defaultUnreadJumpDeps);
}

/** Provider recovery belongs to the live end; a page with newer messages still to load hides it. */
export function liveEndRunError<T>(runError: T | null, pinnedNewerCursor: number | null): T | null {
  return pinnedNewerCursor === null ? runError : null;
}
