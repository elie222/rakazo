import type { MessageAuthor, MessageBlock } from "@rakazo/contracts";
import { peerReceiptMarksUnread } from "@rakazo/contracts";
import { isRetiredImportSetup, isToolActivityBlock } from "../runs/tool-activity.js";
import { messageReaction } from "./message-reactions.js";
import { messageUnreadFor } from "./message-replies.js";
import { isDeliveryMessage, isPeerReceiptBlocks } from "./message-visibility.js";

export type DividerCandidate = {
  id: string;
  role: string;
  seq?: number;
  author?: MessageAuthor;
  blocks?: readonly MessageBlock[];
  replyToMessageId?: string | null;
  replyQuotes?: unknown;
};

type SubstantiveUnreadCandidate = {
  role: string;
  author?: MessageAuthor;
  blocks: readonly MessageBlock[];
  replyToMessageId?: string | null;
  replyQuotes?: unknown;
  reactionVisible?: boolean;
};

/**
 * Whether a stored message has at least one block (or reply quotes) rendered in the transcript.
 * Delivery prompts, retired import setups, dismissed focus choices, and (unless enabled) tool
 * activity blocks never render on their own.
 */
export function hasVisibleMessageContent(
  message: { blocks: readonly MessageBlock[]; replyQuotes?: unknown },
  showToolActivity = false,
): boolean {
  if (isDeliveryMessage(message.blocks)) return false;
  if (Array.isArray(message.replyQuotes) && message.replyQuotes.length > 0) return true;
  return message.blocks.some(
    (block) =>
      !isRetiredImportSetup(block) &&
      !(block.kind === "choice" && block.answerId === "_dismissed") &&
      (!isToolActivityBlock(block) || (showToolActivity && block.kind === "steps")),
  );
}

/**
 * Whether a message survives transcript filtering (excluding peer/background run pruning) as a
 * visible row: includes own messages and peer receipt chips, excludes delivery prompts, reactions,
 * and hidden-only tool/retired/dismissed blocks.
 */
export function isVisibleTranscriptMessage(
  message: Pick<SubstantiveUnreadCandidate, "role" | "blocks" | "replyToMessageId" | "replyQuotes">,
  showToolActivity = false,
  reactionVisible = false,
): boolean {
  return (
    hasVisibleMessageContent(message, showToolActivity) &&
    (reactionVisible || !messageReaction({ ...message, blocks: [...message.blocks] }))
  );
}

/**
 * Whether a message counts as a substantive visible unread message for `meId`.
 * Shared between server `findFirstUnreadMessageId` and client `unreadDividerMessageId`.
 */
export function isUnreadSubstantiveMessage(
  message: SubstantiveUnreadCandidate,
  meId?: string,
): boolean {
  return (
    isVisibleTranscriptMessage(message, false, message.reactionVisible ?? false) &&
    (!isPeerReceiptBlocks(message.blocks) || peerReceiptMarksUnread(message.blocks)) &&
    messageUnreadFor(message, meId)
  );
}

function reactionVisibleInTranscript(
  message: DividerCandidate,
  messageIds: ReadonlySet<string>,
  linkedAnswerIds: ReadonlySet<string>,
): boolean {
  if (!message.blocks || !messageReaction({ ...message, blocks: [...message.blocks] })) {
    return false;
  }
  return linkedAnswerIds.has(message.id) || !messageIds.has(message.replyToMessageId ?? "");
}

function isDividerUnreadCandidate(message: DividerCandidate, meId?: string): boolean {
  if (message.seq === undefined || !messageUnreadFor(message, meId)) return false;
  if (!message.blocks) return true;
  return isUnreadSubstantiveMessage({ ...message, blocks: message.blocks }, meId);
}

/**
 * The message the "New" divider sits above: the first message after the seq the user had read
 * up to when the chat opened that is new to them, a bot's or another member's. Their own
 * messages never start it, and it never sits above the start of the chat, where there is
 * nothing read to divide from. `olderCursor` is the seq the loaded page starts at, hidden
 * messages included (null once nothing older is left).
 *
 * `knownFirstUnreadId` carries 3-state server knowledge:
 * - `string`: authoritative first unread target (suppresses later receipts while off-page).
 * - `null`: server confirmed no substantive unread message exists.
 * - `undefined`: unqueried / older / timed-out server; falls back to `#8441` receipt detection.
 *
 * `messages` are in reading order.
 */
export function unreadDividerMessageId(
  messages: readonly DividerCandidate[],
  readUpToSeq: number | null,
  olderCursor: number | null,
  meId?: string,
  knownFirstUnreadId?: string | null,
): string | null {
  if (readUpToSeq === null || knownFirstUnreadId === null) return null;
  let index = -1;
  const missingReadPosition = olderCursor !== null && olderCursor > readUpToSeq + 1;
  const messageIds = new Set(messages.map((message) => message.id));
  const linkedAnswerIds = new Set(
    messages.flatMap((message) =>
      (message.blocks ?? []).flatMap((block) =>
        block.kind === "ask" && block.status === "answered" && block.answerMessageId
          ? [block.answerMessageId]
          : [],
      ),
    ),
  );
  const withReactionContext = (message: DividerCandidate): DividerCandidate => ({
    ...message,
    reactionVisible: reactionVisibleInTranscript(message, messageIds, linkedAnswerIds),
  });
  const firstUnreadCandidate = (message: DividerCandidate) =>
    isDividerUnreadCandidate(withReactionContext(message), meId) && message.seq! > readUpToSeq;
  if (typeof knownFirstUnreadId === "string") {
    index = messages.findIndex(
      (message) => message.id === knownFirstUnreadId && firstUnreadCandidate(message),
    );
    if (index === -1 && !missingReadPosition) index = messages.findIndex(firstUnreadCandidate);
  } else if (!missingReadPosition) {
    index = messages.findIndex(firstUnreadCandidate);
  } else if (
    messages.some(
      (message) =>
        message.seq !== undefined &&
        message.seq > readUpToSeq &&
        peerReceiptMarksUnread(message.blocks),
    )
  ) {
    index = messages.findIndex(firstUnreadCandidate);
  }
  if (index === -1) return null;
  if (olderCursor === null) {
    const hasEarlierVisible = messages
      .slice(0, index)
      .some(
        (c) =>
          !c.blocks ||
          isVisibleTranscriptMessage(
            { ...withReactionContext(c), blocks: c.blocks },
            false,
            withReactionContext(c).reactionVisible ?? false,
          ),
      );
    if (!hasEarlierVisible) return null;
  }
  return messages[index]?.id ?? null;
}

/** A voice card gets the divider above it when any message inside it starts the unread part. */
export function voiceChatHoldsMessage(
  group: { messages: readonly { id: string }[] },
  messageId: string | null,
): boolean {
  return messageId !== null && group.messages.some((message) => message.id === messageId);
}

/**
 * Starts tasks in queue order after the prior task settles or reaches `maxWaitMs` from its
 * start. Failed tasks do not block the queue. A timeout only releases the queue; it does not
 * cancel the task or its effects.
 */
export function createSerialQueue(maxWaitMs = 10_000): <T>(task: () => Promise<T>) => Promise<T> {
  // The last queued task's settlement or timeout; null while the queue is idle.
  let tail: Promise<void> | null = null;
  return (task) => {
    const previous = tail ?? Promise.resolve();
    const run = previous.then(task);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    const released = previous.then(() => waitAtMost(settled, maxWaitMs));
    tail = released;
    void released.then(() => {
      if (tail === released) tail = null;
    });
    return run;
  };
}

/**
 * One serial queue per chat: reads stay in order within a chat, and a slow read in one chat
 * never holds up another's.
 */
export function createChatQueues(
  maxWaitMs = 10_000,
): <T>(chat: string, task: () => Promise<T>) => Promise<T> {
  const queues = new Map<string, ReturnType<typeof createSerialQueue>>();
  return (chat, task) => {
    let queue = queues.get(chat);
    if (!queue) {
      queue = createSerialQueue(maxWaitMs);
      queues.set(chat, queue);
    }
    return queue(task);
  };
}

function waitAtMost(previous: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void previous.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** What the open chat's "New" divider follows: the earliest markRead answer of the visit. */
export type ReadBoundary = {
  visit: number;
  seq: number | null;
  firstUnreadMessageId?: string | null;
  order?: number;
};

/**
 * Keeps the earliest markRead answer of the open visit (lowest `order`, or first arrival when
 * omitted). An answer from an earlier visit is dropped, and an explicit clear (`order: 0`) wins
 * over any later arrival for the same visit.
 */
export function settleReadBoundary(
  current: ReadBoundary | null,
  openVisit: number,
  answer: ReadBoundary,
): ReadBoundary | null {
  if (answer.visit !== openVisit) return current;
  if (current?.visit !== openVisit) return answer;
  return (answer.order ?? 0) < (current.order ?? 0) ? answer : current;
}

type UnreadJumpPillInput = {
  readBoundary: ReadBoundary | null;
  visibleMessages: readonly DividerCandidate[];
  olderCursor: number | null;
  dividerVisibleInViewport: boolean;
  viewingJumpedWindow: boolean;
  dismissed: boolean;
  meId?: string;
};

export type UnreadJumpPillState = {
  visible: boolean;
  mode: "in-page" | "cross-page";
  targetMessageId: string | null;
};

export const HIDDEN_UNREAD_JUMP_PILL: UnreadJumpPillState = {
  visible: false,
  mode: "in-page",
  targetMessageId: null,
};

/** Follows chained fold maps (`child_bot` mentions, page cards, peer exchanges) to a rendered row id. */
export function resolveFoldedMessageId(
  id: string | null | undefined,
  ...maps: readonly (ReadonlyMap<string, string> | undefined)[]
): string | null {
  if (!id) return null;
  let current = id;
  for (const map of maps) {
    if (map) current = map.get(current) ?? current;
  }
  return current;
}

/** Returns `boundary` with `firstUnreadMessageId` resolved through client fold maps. */
export function withResolvedFirstUnread(
  boundary: ReadBoundary | null,
  ...maps: readonly (ReadonlyMap<string, string> | undefined)[]
): ReadBoundary | null {
  const raw = boundary?.firstUnreadMessageId;
  if (!boundary || raw == null) return boundary;
  const resolved = resolveFoldedMessageId(raw, ...maps);
  return resolved === raw ? boundary : { ...boundary, firstUnreadMessageId: resolved };
}

/**
 * Resolves the top "jump to new messages" pill for the open visit: either in-page (when the
 * divider is already loaded above the viewport), cross-page (when unloaded older history holds
 * the server-located `firstUnreadMessageId`), or hidden. Older servers omit `firstUnreadMessageId`,
 * gracefully falling back to in-page `"New messages"` without extra probing.
 */
export function resolveUnreadJumpPill({
  readBoundary,
  visibleMessages,
  olderCursor,
  dividerVisibleInViewport,
  viewingJumpedWindow,
  dismissed,
  meId,
}: UnreadJumpPillInput): UnreadJumpPillState {
  if (
    readBoundary?.seq == null ||
    dismissed ||
    viewingJumpedWindow ||
    readBoundary.firstUnreadMessageId === null
  ) {
    return HIDDEN_UNREAD_JUMP_PILL;
  }

  const dividerId = unreadDividerMessageId(
    visibleMessages,
    readBoundary.seq,
    olderCursor,
    meId,
    readBoundary.firstUnreadMessageId,
  );
  if (dividerId !== null) {
    if (dividerVisibleInViewport) return HIDDEN_UNREAD_JUMP_PILL;
    return {
      visible: true,
      mode: "in-page",
      targetMessageId: dividerId,
    };
  }

  if (
    olderCursor !== null &&
    olderCursor > readBoundary.seq + 1 &&
    typeof readBoundary.firstUnreadMessageId === "string" &&
    readBoundary.firstUnreadMessageId.length > 0
  ) {
    return {
      visible: true,
      mode: "cross-page",
      targetMessageId: readBoundary.firstUnreadMessageId,
    };
  }

  return HIDDEN_UNREAD_JUMP_PILL;
}

/**
 * Any sent message, the user's own included, can be marked unread; the next open starts the
 * divider at the first reply from it. Live progress and subagent rows aren't stored messages.
 */
export function canMarkMessageUnread(message: { id: string }): boolean {
  return !message.id.startsWith("progress:") && !message.id.startsWith("subagent:");
}
