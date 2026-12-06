import type {
  ThreadScrollState,
  UnreadJumpOutcome,
  UnreadJumpProgress,
  UnreadWindowPage,
} from "@rakazo/core";
import {
  executeUnreadJump,
  foldPeerReplies,
  isUnreadJumpCurrent,
  jumpTargetId,
  leaveThreadWindow,
  peerExchangeLines,
} from "@rakazo/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { MobileMessage, MobileSnapshot } from "../api/mobile-types";
import type { SavedChatsScope } from "../inbox/saved-chats";
import type { ThreadScrollBehavior } from "./scroll/thread-scroll";
import type { ThreadJumpAnchor } from "./thread-jump";
import type { DismissedChoiceQuestions } from "./thread-transcript";
import { projectVisibleMobileMessages } from "./thread-transcript";

/** The page a search or unread jump pinned the chat to, until it rejoins the live thread. */
export type PinnedThreadWindow = {
  botId?: string;
  groupId?: string;
  messageId: string;
  threadId: string;
  newerCursor: number | null;
  coveredThroughSeq?: number;
  probeSeq?: number;
};

/** The chat screen's state that places it on a pinned page or on the live thread. */
export type ThreadWindow = {
  pinnedAroundRef: RefObject<PinnedThreadWindow | null>;
  jumpScrollTarget: RefObject<string | null>;
  jumpAnchor: RefObject<ThreadJumpAnchor>;
  joinPinnedAfterLayout: RefObject<number | null>;
  expandedHistoryThread: RefObject<string | null>;
  scrollBehavior: RefObject<ThreadScrollBehavior>;
  snapRef: RefObject<MobileSnapshot | null>;
  setThreadScrollState: (state: ThreadScrollState) => void;
  commitSnap: (next: MobileSnapshot | null) => void;
};

export type ThreadJump = ThreadWindow & {
  historyEpoch: RefObject<number>;
  jumpGeneration: RefObject<number>;
  activeBotId: RefObject<string | undefined>;
  activeGroupId: RefObject<string | undefined>;
  newerLoadFailed: RefObject<boolean>;
  pinnedScrollMetrics: RefObject<{ offset: number; viewport: number; content: number }>;
  snapshotOrigin: RefObject<SavedChatsScope | null>;
  unreadJumpProgress?: RefObject<UnreadJumpProgress<MobileSnapshot> | null>;
  setExpandedPeerMarkers: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setShowingSaved: (showing: boolean) => void;
};

export type ThreadUnreadJumpTarget = {
  botId?: string;
  groupId?: string;
  readSeq: number;
  meId?: string;
  dismissedChoiceQuestions?: DismissedChoiceQuestions;
  maxProbes?: number;
};

export type ThreadUnreadJumpDeps = {
  getLiveScope: () => Promise<SavedChatsScope | null>;
  isScopeCurrent: (scope: SavedChatsScope) => boolean;
  fetchSnapshot: (target: { botId?: string; groupId?: string }) => Promise<MobileSnapshot>;
  fetchAround: (
    target: { botId?: string; groupId?: string },
    seq: number,
  ) => Promise<UnreadWindowPage<MobileMessage> | null>;
};

/** Leaves a pinned page for the live thread, which mounts at the latest message. */
export function showLatestThread(thread: ThreadWindow) {
  const pinned = thread.pinnedAroundRef.current;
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

/** Pins the chat to an already-loaded message without a network round-trip. */
export function jumpToLoadedThreadMessage(
  jump: ThreadJump,
  target: { botId?: string; groupId?: string; messageId: string },
): boolean {
  const snap = jump.snapRef.current;
  if (!snap) return false;
  const threadTarget = target.groupId ? { groupId: target.groupId } : { botId: target.botId! };
  const transcript = foldPeerReplies(snap.messages, { includePeerReceipts: true });
  const receiptId = jumpTargetId(transcript, target.messageId);
  const messageId = peerExchangeLines(transcript).lineOf.get(receiptId) ?? receiptId;
  if (!snap.messages.some((message) => message.id === messageId)) return false;
  jump.jumpGeneration.current += 1;
  if (jump.unreadJumpProgress) jump.unreadJumpProgress.current = null;
  jump.expandedHistoryThread.current = snap.threadId;
  jump.pinnedAroundRef.current = {
    ...threadTarget,
    messageId,
    threadId: snap.threadId,
    newerCursor: null,
  };
  jump.jumpAnchor.current.begin(messageId);
  jump.jumpScrollTarget.current = messageId;
  jump.newerLoadFailed.current = false;
  jump.joinPinnedAfterLayout.current = null;
  jump.pinnedScrollMetrics.current = { offset: 0, viewport: 0, content: 0 };
  const markerId = transcript.markerOf.get(messageId);
  if (markerId) {
    jump.setExpandedPeerMarkers((expanded) =>
      expanded.has(markerId) ? expanded : new Set(expanded).add(markerId),
    );
  }
  jump.setThreadScrollState(jump.scrollBehavior.current.state());
  return true;
}

/**
 * Opens the page around the first unread message after `readSeq` using the shared core unread-jump
 * coordinator, keeping platform ref/state updates local to mobile.
 */
export async function runThreadUnreadJump(
  jump: ThreadJump,
  target: ThreadUnreadJumpTarget,
  deps: ThreadUnreadJumpDeps,
): Promise<UnreadJumpOutcome> {
  const threadTarget = target.groupId ? { groupId: target.groupId } : { botId: target.botId! };
  const epoch = jump.historyEpoch.current;
  jump.jumpGeneration.current += 1;
  const jumpId = jump.jumpGeneration.current;
  const scope = await deps.getLiveScope();
  const result = await executeUnreadJump({
    readUpToSeq: target.readSeq,
    meId: target.meId,
    maxProbes: target.maxProbes,
    progress: jump.unreadJumpProgress?.current ?? null,
    stillCurrent: () =>
      isUnreadJumpCurrent({
        epoch,
        currentEpoch: () => jump.historyEpoch.current,
        jumpId,
        currentJumpId: () => jump.jumpGeneration.current,
        target: threadTarget,
        currentBotId: () => jump.activeBotId.current,
        currentGroupId: () => jump.activeGroupId.current,
        isValid: () => Boolean(scope && deps.isScopeCurrent(scope)),
      }),
    fetchSnapshot: () => deps.fetchSnapshot(threadTarget),
    fetchAround: (seq) => deps.fetchAround(threadTarget, seq),
    getLiveSnapshot: () => jump.snapRef.current,
    visibleMessages: (messages) =>
      projectVisibleMobileMessages(messages, target.dismissedChoiceQuestions),
  });
  if (result.status === "aborted") return "aborted";
  if (result.status === "empty") {
    if (jump.unreadJumpProgress) jump.unreadJumpProgress.current = null;
    return "empty";
  }
  if (result.status === "exhausted") {
    if (jump.unreadJumpProgress) jump.unreadJumpProgress.current = result.progress;
    return "exhausted";
  }
  if (jump.unreadJumpProgress) jump.unreadJumpProgress.current = null;
  const next = result.window.snapshot;
  jump.expandedHistoryThread.current = next.threadId;
  jump.pinnedAroundRef.current = {
    ...threadTarget,
    messageId: result.messageId,
    threadId: next.threadId,
    newerCursor: result.window.newerCursor,
    coveredThroughSeq: result.coveredThroughSeq,
    probeSeq: result.probeSeq,
  };
  jump.jumpAnchor.current.begin(result.messageId);
  jump.jumpScrollTarget.current = result.messageId;
  jump.newerLoadFailed.current = false;
  jump.joinPinnedAfterLayout.current = null;
  jump.pinnedScrollMetrics.current = { offset: 0, viewport: 0, content: 0 };
  jump.setThreadScrollState(jump.scrollBehavior.current.state());
  jump.snapshotOrigin.current = scope;
  if (result.markerId) {
    const markerId = result.markerId;
    jump.setExpandedPeerMarkers((expanded) =>
      expanded.has(markerId) ? expanded : new Set(expanded).add(markerId),
    );
  }
  jump.commitSnap(next);
  jump.setShowingSaved(false);
  return "landed";
}
