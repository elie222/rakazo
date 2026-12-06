import type { MessageAuthor, MessageBlock } from "@rakazo/contracts";
import { peerExchangeLines } from "../peers/peer-exchanges.js";
import type { ThreadHistory, ThreadWindow } from "./message-pages.js";
import {
  advanceThreadWindowPage,
  mergeLiveTailIntoWindow,
  nextThreadWindowProbe,
  openThreadWindow,
  threadWindowMessages,
} from "./message-pages.js";
import { messageUnreadFor } from "./message-replies.js";
import { foldPeerReplies, jumpTargetId } from "./message-visibility.js";

type DividerCandidate = { id: string; role: string; seq?: number; author?: MessageAuthor };

/**
 * The message the "New" divider sits above: the first message after the seq the user had read
 * up to when the chat opened that is new to them, a bot's or another member's. Their own
 * messages never start it, and it never sits above the start of the chat, where there is
 * nothing read to divide from. `olderCursor` is the seq the loaded page starts at, hidden
 * messages included (null once nothing older is left); while the first unread seq is older
 * than that, it waits. `messages` are in reading order.
 */
export function unreadDividerMessageId(
  messages: readonly DividerCandidate[],
  readUpToSeq: number | null,
  olderCursor: number | null,
  meId?: string,
): string | null {
  if (readUpToSeq === null) return null;
  if (olderCursor !== null && olderCursor > readUpToSeq + 1) return null;
  const index = messages.findIndex(
    (message) =>
      messageUnreadFor(message, meId) && message.seq !== undefined && message.seq > readUpToSeq,
  );
  if (index === -1 || (index === 0 && olderCursor === null)) return null;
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

/** What the open chat's "New" divider follows: the first markRead answer of the visit. */
export type ReadBoundary = { visit: number; seq: number | null };

/**
 * Keeps the first markRead answer of the open visit. An answer that started in an earlier
 * visit, such as a chat the user has since left, is dropped.
 */
export function settleReadBoundary(
  current: ReadBoundary | null,
  openVisit: number,
  answer: ReadBoundary,
): ReadBoundary | null {
  if (answer.visit !== openVisit) return current;
  return current?.visit === openVisit ? current : answer;
}

/**
 * Any sent message, the user's own included, can be marked unread; the next open starts the
 * divider at the first reply from it. Live progress and subagent rows aren't stored messages.
 */
export function canMarkMessageUnread(message: { id: string }): boolean {
  return !message.id.startsWith("progress:") && !message.id.startsWith("subagent:");
}

export type UnreadJumpTarget =
  | { kind: "none" }
  | { kind: "message"; messageId: string }
  | { kind: "older-page"; seq: number };

/**
 * Where a "New messages" jump goes for the currently loaded messages.
 * - While an unloaded older page could hold the first unread message, points at the first unread
 *   seq (`older-page`), always non-negative even when `readUpToSeq === -1`.
 * - Otherwise points at the first unread message in `messages`, including the very first message
 *   in the chat (where `unreadDividerMessageId` intentionally draws no divider).
 */
export function unreadJumpTarget(
  messages: readonly DividerCandidate[],
  readUpToSeq: number | null,
  olderCursor: number | null,
  meId?: string,
): UnreadJumpTarget {
  if (readUpToSeq === null) return { kind: "none" };
  if (olderCursor !== null && olderCursor > readUpToSeq + 1) {
    return { kind: "older-page", seq: Math.max(0, readUpToSeq + 1) };
  }
  const firstUnread = messages.find(
    (message) =>
      messageUnreadFor(message, meId) && message.seq !== undefined && message.seq > readUpToSeq,
  );
  return firstUnread ? { kind: "message", messageId: firstUnread.id } : { kind: "none" };
}

export type UnreadWindowPage<TMessage extends DividerCandidate & { blocks?: MessageBlock[] }> =
  ThreadHistory<TMessage> & {
    coveredThroughSeq?: number | null;
  };

export type UnreadWindowProgress<TSnapshot> = {
  /** Partial window already accumulated (null while still skipping an initial empty seq gap). */
  window: ThreadWindow<TSnapshot> | null;
  coveredThroughSeq?: number;
  nextProbeSeq: number;
};

export type ResolvedUnreadWindow<TSnapshot> =
  | { status: "aborted"; window: null; messageId: null }
  | { status: "empty"; window: null; messageId: null }
  | {
      status: "exhausted";
      window: ThreadWindow<TSnapshot> | null;
      messageId: null;
      coveredThroughSeq?: number;
      probeSeq?: number;
      nextProbeSeq: number;
      progress: UnreadWindowProgress<TSnapshot>;
    }
  | {
      status: "landed";
      window: ThreadWindow<TSnapshot>;
      messageId: string;
      coveredThroughSeq?: number;
      probeSeq?: number;
    };

/**
 * Resolves the page window for a cross-page unread jump, starting at `max(0, readUpToSeq + 1)`
 * (or resuming from prior bounded probe progress). If the initial window contains only hidden or
 * self-authored messages after `readUpToSeq`, probes forward up to `maxProbes` hops while keeping
 * `olderCursor <= readUpToSeq + 1`. Falls back to the first visible message after `readUpToSeq`
 * only after reaching the live end (`newerCursor === null`); if `maxProbes` is exhausted before
 * reaching the live end, returns `"exhausted"` with resumable progress instead of landing early.
 */
export async function resolveUnreadWindow<
  TMessage extends DividerCandidate & { blocks?: MessageBlock[] },
  TSnapshot extends ThreadHistory<TMessage> & { cursor?: number },
>({
  latest,
  readUpToSeq,
  fetchAround,
  visibleMessages,
  meId,
  maxProbes = 5,
  resume,
}: {
  latest: TSnapshot & { messages: readonly TMessage[] };
  readUpToSeq: number;
  /** Returns null to abort probing (e.g. if the user left the chat). */
  fetchAround: (seq: number) => Promise<UnreadWindowPage<NoInfer<TMessage>> | null>;
  visibleMessages: (messages: readonly NoInfer<TMessage>[]) => readonly DividerCandidate[];
  meId?: string;
  maxProbes?: number;
  resume?: UnreadWindowProgress<TSnapshot> | null;
}): Promise<ResolvedUnreadWindow<TSnapshot>> {
  const firstVisibleMatch = (win: ThreadWindow<TSnapshot>) => {
    const visible = visibleMessages(threadWindowMessages(win.snapshot.messages, win.newerCursor));
    const unread = visible.find(
      (message) =>
        messageUnreadFor(message, meId) && message.seq !== undefined && message.seq > readUpToSeq,
    );
    if (unread) return { unreadId: unread.id, fallbackId: unread.id };
    const fallback = visible.find(
      (message) => message.seq !== undefined && message.seq > readUpToSeq,
    );
    return { unreadId: null, fallbackId: fallback?.id ?? null };
  };

  const latestOldestSeq = latest.messages.reduce<number | null>(
    (oldest, message) =>
      typeof message.seq === "number" &&
      !message.id.startsWith("progress:") &&
      !message.id.startsWith("subagent:")
        ? Math.min(oldest ?? message.seq, message.seq)
        : oldest,
    null,
  );

  const initialProbe = Math.max(0, readUpToSeq + 1);
  let remainingProbes = Math.max(0, maxProbes);
  let current: ThreadWindow<TSnapshot>;
  let covered: number | undefined;
  let nextProbe: number | undefined;

  if (
    resume?.window &&
    resume.window.snapshot.threadId === latest.threadId &&
    resume.window.newerCursor !== null
  ) {
    current = mergeLiveTailIntoWindow(resume.window, latest);
    covered = resume.coveredThroughSeq;
    nextProbe = resume.nextProbeSeq;
  } else {
    let probe = resume ? Math.max(initialProbe, resume.nextProbeSeq) : initialProbe;
    let advancedPastEmpty = probe > initialProbe;
    let firstPage = await fetchAround(probe);
    if (!firstPage || firstPage.threadId !== latest.threadId) {
      return { status: "aborted", window: null, messageId: null };
    }

    // Advance past an empty seq gap before opening the window so we do not fall straight to latest.
    while (
      firstPage.messages.length === 0 &&
      remainingProbes > 0 &&
      firstPage.coveredThroughSeq != null &&
      latestOldestSeq !== null &&
      firstPage.coveredThroughSeq + 1 < latestOldestSeq &&
      firstPage.coveredThroughSeq + 1 > probe
    ) {
      remainingProbes -= 1;
      probe = firstPage.coveredThroughSeq + 1;
      const nextPage = await fetchAround(probe);
      if (!nextPage || nextPage.threadId !== latest.threadId) {
        return { status: "aborted", window: null, messageId: null };
      }
      firstPage = nextPage;
      advancedPastEmpty = true;
    }

    // If the gap stayed empty, only land on latest when coverage reached it; otherwise preserve
    // progress if probing hit maxProbes, or return empty if the gap stalled.
    if (firstPage.messages.length === 0) {
      const reachedLatest =
        firstPage.coveredThroughSeq != null &&
        latestOldestSeq !== null &&
        firstPage.coveredThroughSeq + 1 >= latestOldestSeq;
      if (!reachedLatest) {
        if (
          remainingProbes === 0 &&
          firstPage.coveredThroughSeq != null &&
          latestOldestSeq !== null &&
          firstPage.coveredThroughSeq + 1 < latestOldestSeq &&
          firstPage.coveredThroughSeq + 1 > probe
        ) {
          const resumeProbe = firstPage.coveredThroughSeq + 1;
          return {
            status: "exhausted",
            window: null,
            messageId: null,
            coveredThroughSeq: firstPage.coveredThroughSeq,
            nextProbeSeq: resumeProbe,
            progress: {
              window: null,
              coveredThroughSeq: firstPage.coveredThroughSeq,
              nextProbeSeq: resumeProbe,
            },
          };
        }
        return { status: "empty", window: null, messageId: null };
      }
      const clampedOlderCursor =
        latest.olderCursor !== null && initialProbe > 0
          ? Math.min(latest.olderCursor, initialProbe)
          : null;
      const latestWindow: ThreadWindow<TSnapshot> = {
        snapshot: { ...latest, olderCursor: clampedOlderCursor },
        newerCursor: null,
      };
      const match = firstVisibleMatch(latestWindow);
      const targetId = match.unreadId ?? match.fallbackId;
      return targetId
        ? { status: "landed", window: latestWindow, messageId: targetId }
        : { status: "empty", window: null, messageId: null };
    }

    // Advancing past an empty gap must keep olderCursor <= initialProbe so the New divider renders.
    const openedPage =
      advancedPastEmpty && firstPage.olderCursor !== null && firstPage.olderCursor > initialProbe
        ? { ...firstPage, olderCursor: initialProbe > 0 ? initialProbe : null }
        : firstPage;

    current = openThreadWindow(latest, openedPage);
    covered = firstPage.coveredThroughSeq ?? undefined;
  }

  let match = firstVisibleMatch(current);
  let stalled = false;

  while (!match.unreadId && current.newerCursor !== null && remainingProbes > 0) {
    remainingProbes -= 1;
    const stepProbe = nextThreadWindowProbe(current.newerCursor, covered, nextProbe);
    const page = await fetchAround(stepProbe);
    if (!page || page.threadId !== latest.threadId) {
      return { status: "aborted", window: null, messageId: null };
    }
    const step = advanceThreadWindowPage({
      snapshot: current.snapshot,
      newerCursor: current.newerCursor,
      probe: stepProbe,
      page,
      carriedCoverage: covered,
    });
    current = { snapshot: step.snapshot, newerCursor: step.newerCursor };
    covered = step.coverage ?? covered;
    nextProbe = step.probe;
    match = firstVisibleMatch(current);
    if (step.stalled) {
      stalled = true;
      break;
    }
  }

  if (match.unreadId) {
    return {
      status: "landed",
      window: current,
      messageId: match.unreadId,
      coveredThroughSeq: covered,
      probeSeq: nextProbe,
    };
  }

  // Only fall back to a non-unread visible message once the live end is reached and confirmed.
  if (current.newerCursor === null) {
    if (!match.fallbackId) return { status: "empty", window: null, messageId: null };
    return {
      status: "landed",
      window: current,
      messageId: match.fallbackId,
      coveredThroughSeq: covered,
      probeSeq: nextProbe,
    };
  }

  if (stalled) {
    return { status: "empty", window: null, messageId: null };
  }

  const nextProbeSeq = nextThreadWindowProbe(current.newerCursor, covered, nextProbe);
  return {
    status: "exhausted",
    window: current,
    messageId: null,
    coveredThroughSeq: covered,
    probeSeq: nextProbe,
    nextProbeSeq,
    progress: {
      window: current,
      coveredThroughSeq: covered,
      nextProbeSeq,
    },
  };
}

export type UnreadJumpOutcome = "landed" | "empty" | "aborted" | "exhausted";

export type UnreadJumpGuard = {
  epoch: number;
  currentEpoch: () => number;
  jumpId: number;
  currentJumpId: () => number;
  target: { botId?: string; groupId?: string };
  currentBotId: () => string | undefined;
  currentGroupId: () => string | undefined;
  isValid?: () => boolean;
};

/** Checks whether an in-flight unread jump still targets the active chat and epoch. */
export function isUnreadJumpCurrent(guard: UnreadJumpGuard): boolean {
  return (
    guard.epoch === guard.currentEpoch() &&
    guard.jumpId === guard.currentJumpId() &&
    (!guard.target.groupId || guard.currentGroupId() === guard.target.groupId) &&
    (!guard.target.botId || guard.currentBotId() === guard.target.botId) &&
    (guard.isValid ? guard.isValid() : true)
  );
}

export type UnreadJumpProgress<TSnapshot> = UnreadWindowProgress<TSnapshot> & {
  threadId: string;
  readUpToSeq: number;
};

export type UnreadJumpExecution<TSnapshot> =
  | { status: "aborted" }
  | { status: "empty" }
  | { status: "exhausted"; progress: UnreadJumpProgress<TSnapshot> }
  | {
      status: "landed";
      window: ThreadWindow<TSnapshot>;
      messageId: string;
      markerId?: string;
      coveredThroughSeq?: number;
      probeSeq?: number;
    };

type UnreadJumpMessage = DividerCandidate & {
  blocks: MessageBlock[];
  runId?: string;
  replyToMessageId?: string | null;
};

/**
 * Shared cross-platform unread-jump coordinator: guards staleness across fetches, resolves the
 * unread window (resuming bounded probe progress when provided), merges live-tail updates, and
 * maps folded peer receipts to their rendered row id.
 */
export async function executeUnreadJump<
  TSnapshot extends ThreadHistory<UnreadJumpMessage> & { cursor?: number },
>({
  readUpToSeq,
  meId,
  maxProbes,
  progress,
  stillCurrent,
  fetchSnapshot,
  fetchAround,
  getLiveSnapshot,
  visibleMessages,
}: {
  readUpToSeq: number;
  meId?: string;
  maxProbes?: number;
  progress?: UnreadJumpProgress<TSnapshot> | null;
  stillCurrent: () => boolean;
  fetchSnapshot: () => Promise<TSnapshot>;
  fetchAround: (seq: number) => Promise<UnreadWindowPage<TSnapshot["messages"][number]> | null>;
  getLiveSnapshot: () => TSnapshot | null;
  visibleMessages: (
    messages: readonly TSnapshot["messages"][number][],
  ) => readonly DividerCandidate[];
}): Promise<UnreadJumpExecution<TSnapshot>> {
  if (!stillCurrent()) return { status: "aborted" };
  const latest = await fetchSnapshot();
  if (!stillCurrent()) return { status: "aborted" };
  const resume =
    progress && progress.threadId === latest.threadId && progress.readUpToSeq === readUpToSeq
      ? progress
      : null;
  const resolved = await resolveUnreadWindow({
    latest,
    readUpToSeq,
    meId,
    maxProbes,
    resume,
    visibleMessages,
    fetchAround: async (seq) => {
      if (!stillCurrent()) return null;
      const page = await fetchAround(seq);
      return stillCurrent() ? page : null;
    },
  });
  if (!stillCurrent()) return { status: "aborted" };
  if (resolved.status === "aborted") return { status: "aborted" };
  if (resolved.status === "empty") return { status: "empty" };
  if (resolved.status === "exhausted") {
    const window = resolved.progress.window
      ? mergeLiveTailIntoWindow(resolved.progress.window, getLiveSnapshot())
      : null;
    return {
      status: "exhausted",
      progress: {
        ...resolved.progress,
        window,
        threadId: latest.threadId,
        readUpToSeq,
      },
    };
  }
  const merged = mergeLiveTailIntoWindow(resolved.window, getLiveSnapshot());
  const transcript = foldPeerReplies(merged.snapshot.messages, { includePeerReceipts: true });
  const receiptId = jumpTargetId(transcript, resolved.messageId);
  const messageId = peerExchangeLines(transcript).lineOf.get(receiptId) ?? receiptId;
  const markerId = transcript.markerOf.get(messageId);
  return {
    status: "landed",
    window: merged,
    messageId,
    markerId,
    coveredThroughSeq: resolved.coveredThroughSeq,
    probeSeq: resolved.probeSeq,
  };
}
