import type { ThreadScrollState } from "@rakazo/core";
import {
  foldPeerReplies,
  jumpTargetId,
  leaveJumpedWindow,
  openJumpedWindow,
  peerExchangeLines,
  projectBotMentions,
  reconcileThreadViewRefresh,
  resetThreadViewHistory,
  visibleThreadMessages,
} from "@rakazo/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { rpc } from "../api/api";
import { isVerifiedScopeCurrent } from "../api/verified-scope";
import type { SavedChatsScope } from "../inbox/saved-chats";
import { liveSavedChatsScope } from "../inbox/saved-chats";
import type { ThreadScrollBehavior } from "./scroll/thread-scroll";
import type { MobileThreadView } from "./thread-history";
import type { ThreadJumpAnchor } from "./thread-jump";

/** The UI jump target keeping mobile's non-inverted ScrollView mounted until returning to latest. */
export type PinnedScrollTarget = {
  botId?: string;
  groupId?: string;
  messageId: string;
  threadId: string;
};

/** The chat screen's state that places it on a jumped page or on the live thread. */
type ThreadWindow = {
  pinnedScrollTarget: RefObject<PinnedScrollTarget | null>;
  jumpScrollTarget: RefObject<string | null>;
  jumpAnchor: RefObject<ThreadJumpAnchor>;
  joinPinnedAfterLayout: RefObject<number | null>;
  scrollBehavior: RefObject<ThreadScrollBehavior>;
  viewRef: RefObject<MobileThreadView | null>;
  jumpGeneration?: RefObject<number>;
  setThreadScrollState: (state: ThreadScrollState) => void;
  commitView: (next: MobileThreadView | null) => void;
};

export type ThreadJump = ThreadWindow & {
  historyEpoch: RefObject<number>;
  jumpGeneration: RefObject<number>;
  activeBotId: RefObject<string | undefined>;
  activeGroupId: RefObject<string | undefined>;
  newerLoadFailed: RefObject<boolean>;
  pinnedScrollMetrics: RefObject<{ offset: number; viewport: number; content: number }>;
  snapshotOrigin: RefObject<SavedChatsScope | null>;
  setExpandedPeerMarkers: Dispatch<SetStateAction<ReadonlySet<string>>>;
};

/** Leaves a pinned page or jumped window for the live thread, which mounts at the latest message. */
export function showLatestThread(thread: ThreadWindow) {
  if (thread.jumpGeneration) thread.jumpGeneration.current += 1;
  thread.pinnedScrollTarget.current = null;
  thread.joinPinnedAfterLayout.current = null;
  thread.jumpScrollTarget.current = null;
  thread.jumpAnchor.current.release();
  thread.scrollBehavior.current.jumpToLatest();
  // Clearing the pinned refs must render even when the view and scroll flags are unchanged.
  thread.setThreadScrollState(thread.scrollBehavior.current.state());
  const current = thread.viewRef.current;
  thread.commitView(current ? resetThreadViewHistory(current) : null);
}

/** Opens the page around a message and pins the chat to it. */
export async function applyThreadMessageJump(
  jump: ThreadJump,
  target: { botId?: string; groupId?: string; messageId: string },
): Promise<boolean> {
  const threadTarget = target.groupId ? { groupId: target.groupId } : { botId: target.botId! };
  const epoch = jump.historyEpoch.current;
  jump.jumpGeneration.current += 1;
  const jumpId = jump.jumpGeneration.current;
  const scope = await liveSavedChatsScope();
  if (!scope || !isVerifiedScopeCurrent(scope)) return false;
  const [snap, page] = await Promise.all([
    rpc("threads/get", threadTarget),
    rpc("threads/messages", {
      ...threadTarget,
      around: { messageId: target.messageId },
    }),
  ]);
  // The epoch check drops a jump that raced a conversation clear (or a bot switch); the
  // generation check drops an older same-thread jump that finished after a newer one.
  const isCurrentJump = () =>
    epoch === jump.historyEpoch.current &&
    jumpId === jump.jumpGeneration.current &&
    isVerifiedScopeCurrent(scope) &&
    (!target.groupId || jump.activeGroupId.current === target.groupId) &&
    (!target.botId || jump.activeBotId.current === target.botId);
  if (!isCurrentJump()) return false;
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
  const targetInPage = page.messages.some((message) => message.id === messageId);
  const hasDurableTarget = page.messages.some(
    (message) => message.id === messageId && typeof message.seq === "number",
  );
  const openTargetView = (latestSnap: typeof snap) => {
    const baseView = reconcileThreadViewRefresh(jump.viewRef.current, latestSnap, true);
    const candidate = targetInPage
      ? openJumpedWindow(baseView, page, page.coveredThroughSeq)
      : leaveJumpedWindow(baseView);
    const landed =
      targetInPage && visibleThreadMessages(candidate).some((message) => message.id === messageId);
    return { candidate, landed };
  };
  let { candidate: nextView, landed: targetLanded } = openTargetView(snap);
  // An independent around read can see newer rows than the snapshot read; refresh once so
  // openJumpedWindow does not discard a valid ahead-of-tail page.
  if (hasDurableTarget && !targetLanded && page.threadId === snap.threadId) {
    const freshSnap = await rpc("threads/get", threadTarget);
    if (!isCurrentJump()) return false;
    ({ candidate: nextView, landed: targetLanded } = openTargetView(freshSnap));
  }
  jump.pinnedScrollTarget.current = targetLanded
    ? {
        ...threadTarget,
        messageId,
        threadId: page.threadId,
      }
    : null;
  jump.jumpAnchor.current.begin(targetLanded ? messageId : null);
  jump.jumpScrollTarget.current = targetLanded ? messageId : null;
  jump.newerLoadFailed.current = false;
  jump.joinPinnedAfterLayout.current = null;
  jump.pinnedScrollMetrics.current = { offset: 0, viewport: 0, content: 0 };
  // Publish the jump refs even when the opened snapshot is already visible.
  jump.setThreadScrollState(jump.scrollBehavior.current.state());
  jump.snapshotOrigin.current = scope;
  // A reply folded under its peer marker is only drawn once the marker is expanded.
  const markerId = targetLanded
    ? foldPeerReplies(visibleThreadMessages(nextView), { includePeerReceipts: true }).markerOf.get(
        messageId,
      )
    : undefined;
  if (markerId) {
    jump.setExpandedPeerMarkers((expanded) =>
      expanded.has(markerId) ? expanded : new Set(expanded).add(markerId),
    );
  }
  jump.commitView(nextView);
  return !targetInPage || targetLanded;
}

/** Provider recovery belongs to the live end; an open jumped window hides it. */
export function liveEndRunError<T>(runError: T | null, hasJumpedWindow: boolean): T | null {
  return hasJumpedWindow ? null : runError;
}
