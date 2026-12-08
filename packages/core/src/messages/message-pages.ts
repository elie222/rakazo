import type { MessageBlock } from "@rakazo/contracts";

export interface MessageIdentity {
  id: string;
  seq?: number;
  blocks?: MessageBlock[];
}

export interface ThreadHistory<TMessage extends MessageIdentity> {
  threadId: string;
  messages: readonly TMessage[];
  olderCursor: number | null;
  /** Live skips can arrive before a page read against an older version of the message. */
  skippedImageIds?: Record<string, readonly string[]>;
}

export interface JumpedThreadWindow<TMessage extends MessageIdentity> {
  threadId: string;
  /** Strictly contiguous slice of durable historical messages (no progress:/subagent:), ascending by seq. */
  messages: readonly TMessage[];
  olderCursor: number | null;
  /** Newest durable message seq present in this window (or coveredThroughSeq if window is empty). */
  newerCursor: number;
  /** Highest seq scanned/covered by server pages from this window (bridges hidden rows like peer-runs). */
  coveredThroughSeq: number;
  /** Next forward probe seq (monotonic; >= coveredThroughSeq + 1 >= newerCursor + 1). */
  probeSeq: number;
}

export type ThreadSnapshotSource = "cached" | "live";

export interface ThreadView<
  TSnapshot extends ThreadHistory<MessageIdentity>,
  TMessage extends MessageIdentity = TSnapshot["messages"][number],
> {
  /** Always clean, contiguous live tail + streaming progress + run state + cacheable snapshot. */
  live: TSnapshot;
  /** Origin of `live`: `"cached"` until a live read replaces it; never regresses for the same thread. */
  source: ThreadSnapshotSource;
  /** Whether `live` holds older history loaded before its initial tail (preserved across refresh in live mode). */
  expandedHistory: boolean;
  /** Non-null when viewing an older jumped history window decoupled from `live`. */
  jumpedWindow: JumpedThreadWindow<TMessage> | null;
}

export function createThreadView<TSnapshot extends ThreadHistory<MessageIdentity>>(
  live: TSnapshot,
  source: ThreadSnapshotSource = "live",
): ThreadView<TSnapshot, TSnapshot["messages"][number]> {
  return {
    live,
    source,
    expandedHistory: false,
    jumpedWindow: null,
  };
}

/** Paint a cached snapshot only before this thread has entered `"live"` state. */
export function applyCachedSnapshot<
  TSnapshot extends ThreadHistory<MessageIdentity>,
  TMessage extends MessageIdentity = TSnapshot["messages"][number],
>(
  view: ThreadView<TSnapshot, TMessage> | null,
  cached: TSnapshot,
): ThreadView<TSnapshot, TMessage> {
  if (view && view.live.threadId === cached.threadId && view.source === "live") return view;
  return {
    live: cached,
    source: "cached",
    expandedHistory: false,
    jumpedWindow: null,
  };
}

/** Only a `"live"` view's clean tail may be persisted to caches; never a cached copy or jumped window. */
export function cacheableThreadSnapshot<
  TSnapshot extends ThreadHistory<MessageIdentity>,
  TMessage extends MessageIdentity = TSnapshot["messages"][number],
>(view: ThreadView<TSnapshot, TMessage> | null): TSnapshot | null {
  return view && view.source === "live" ? view.live : null;
}

export function visibleThreadMessages<
  TSnapshot extends ThreadHistory<MessageIdentity>,
  TMessage extends MessageIdentity = TSnapshot["messages"][number],
>(view: ThreadView<TSnapshot, TMessage> | null): readonly TMessage[] {
  if (!view) return [];
  return (
    view.jumpedWindow ? view.jumpedWindow.messages : view.live.messages
  ) as readonly TMessage[];
}

export function visibleThreadOlderCursor<
  TSnapshot extends ThreadHistory<MessageIdentity>,
  TMessage extends MessageIdentity = TSnapshot["messages"][number],
>(view: ThreadView<TSnapshot, TMessage> | null): number | null {
  if (!view) return null;
  return view.jumpedWindow ? view.jumpedWindow.olderCursor : view.live.olderCursor;
}

/** All loaded messages in ascending order: jumped window (if any) followed by the live tail. */
export function allThreadViewMessages<
  TSnapshot extends ThreadHistory<MessageIdentity>,
  TMessage extends MessageIdentity = TSnapshot["messages"][number],
>(view: ThreadView<TSnapshot, TMessage> | null): readonly TMessage[] {
  if (!view) return [];
  if (!view.jumpedWindow) return view.live.messages as readonly TMessage[];
  return [...view.jumpedWindow.messages, ...(view.live.messages as readonly TMessage[])];
}

export function leaveJumpedWindow<
  TSnapshot extends ThreadHistory<MessageIdentity>,
  TMessage extends MessageIdentity = TSnapshot["messages"][number],
>(view: ThreadView<TSnapshot, TMessage>): ThreadView<TSnapshot, TMessage> {
  if (view.jumpedWindow === null) return view;
  return { ...view, jumpedWindow: null };
}

/** Leave any jumped window and drop expanded live-history retention while keeping `live`. */
export function resetThreadViewHistory<
  TSnapshot extends ThreadHistory<MessageIdentity>,
  TMessage extends MessageIdentity = TSnapshot["messages"][number],
>(view: ThreadView<TSnapshot, TMessage>): ThreadView<TSnapshot, TMessage> {
  if (view.jumpedWindow === null && !view.expandedHistory) return view;
  return { ...view, expandedHistory: false, jumpedWindow: null };
}

export function mergeThreadHistory<
  TMessage extends MessageIdentity,
  TSnapshot extends ThreadHistory<TMessage>,
>(previous: TSnapshot | null, recent: TSnapshot, preserveLoadedHistory = false): TSnapshot {
  if (!previous || previous.threadId !== recent.threadId) return recent;
  const skippedImageIds = recent.skippedImageIds ?? previous.skippedImageIds;
  if (!preserveLoadedHistory) {
    if (!skippedImageIds) return recent;
    const merged = { ...recent, skippedImageIds };
    return { ...merged, messages: applyImageSkips(merged, recent.messages) };
  }
  const merged = { ...recent, ...(skippedImageIds && { skippedImageIds }) };
  return {
    ...merged,
    messages: applyImageSkips(merged, mergeMessagePages(previous.messages, recent.messages)),
    olderCursor: previous.olderCursor,
  };
}

/** Keep a confirmed skip visible even if a refresh or an older page was already in flight. */
export function recordThreadImageSkips<
  TMessage extends MessageIdentity,
  TSnapshot extends ThreadHistory<TMessage>,
>(snapshot: TSnapshot, messageId: string, artifactIds: readonly string[]): TSnapshot {
  const known = snapshot.skippedImageIds;
  const prior = known && Object.hasOwn(known, messageId) ? (known[messageId] ?? []) : [];
  const skips = [...new Set([...prior, ...artifactIds])];
  if (skips.length === 0) return snapshot;
  const next = {
    ...snapshot,
    skippedImageIds: { ...snapshot.skippedImageIds, [messageId]: skips },
  };
  return { ...next, messages: applyImageSkips(next, snapshot.messages) };
}

export function prependThreadHistoryPage<
  TMessage extends MessageIdentity,
  TSnapshot extends ThreadHistory<TMessage>,
>(previous: TSnapshot | null, page: ThreadHistory<TMessage>): TSnapshot | null {
  if (!previous || previous.threadId !== page.threadId || previous.olderCursor == null) {
    return previous;
  }
  return {
    ...previous,
    messages: mergeMessagesById(applyImageSkips(previous, page.messages), previous.messages),
    olderCursor: page.olderCursor,
  };
}

/** Record confirmed image skips on both the live tail and any open jumped window. */
export function recordThreadViewImageSkips<
  TSnapshot extends ThreadHistory<MessageIdentity>,
  TMessage extends MessageIdentity = TSnapshot["messages"][number],
>(
  view: ThreadView<TSnapshot, TMessage>,
  messageId: string,
  artifactIds: readonly string[],
): ThreadView<TSnapshot, TMessage> {
  const nextLive = recordThreadImageSkips(view.live, messageId, artifactIds);
  if (nextLive === view.live) return view;
  const nextWindow = view.jumpedWindow
    ? {
        ...view.jumpedWindow,
        messages: applyImageSkips(nextLive, view.jumpedWindow.messages),
      }
    : null;
  return { ...view, live: nextLive, jumpedWindow: nextWindow };
}

/**
 * Open a historical page around a target message. If the page already reaches `view.live`
 * (including across hidden rows scanned by `coveredThroughSeq`), bridge it directly into `live`
 * with `jumpedWindow: null`; otherwise open a decoupled `jumpedWindow` leaving `live` untouched.
 */
export function openJumpedWindow<
  TSnapshot extends ThreadHistory<MessageIdentity>,
  TMessage extends MessageIdentity = TSnapshot["messages"][number],
>(
  view: ThreadView<TSnapshot, TMessage>,
  page: ThreadHistory<TMessage> & { coveredThroughSeq?: number | null },
  coveredThroughSeq?: number | null,
): ThreadView<TSnapshot, TMessage> {
  if (view.live.threadId !== page.threadId) return view;
  const reported = coveredThroughSeq ?? page.coveredThroughSeq ?? null;
  const liveMessages = view.live.messages as readonly TMessage[];
  const pageDurable = durableSortedMessages(applyImageSkips(view.live, page.messages));
  const pageOldest = oldestDurableSeq(pageDurable);
  const pageNewest = newestDurableSeq(pageDurable);
  const liveOldest = oldestDurableSeq(liveMessages);
  const liveNewest = newestDurableSeq(liveMessages);
  const liveStart = liveStartBoundary(view.live);

  if (pageDurable.length === 0) {
    if (reported === null) return leaveJumpedWindow(view);
    if (liveStart !== null && reported + 1 < liveStart) {
      return {
        ...view,
        jumpedWindow: {
          threadId: page.threadId,
          messages: [],
          olderCursor: page.olderCursor,
          newerCursor: reported,
          coveredThroughSeq: reported,
          probeSeq: reported + 1,
        },
      };
    }
    return leaveJumpedWindow(view);
  }

  const effectiveCovered = reported !== null ? Math.max(pageNewest!, reported) : pageNewest!;
  const pageStart = page.olderCursor ?? pageOldest!;
  if (liveNewest !== null) {
    if (pageStart > liveNewest + 1) {
      return leaveJumpedWindow(view);
    }
  } else if (
    view.live.olderCursor === null ? page.olderCursor !== null : pageStart > view.live.olderCursor
  ) {
    return leaveJumpedWindow(view);
  }
  if (liveStart !== null && effectiveCovered + 1 < liveStart) {
    return {
      ...view,
      jumpedWindow: {
        threadId: page.threadId,
        messages: pageDurable,
        olderCursor: page.olderCursor,
        newerCursor: pageNewest!,
        coveredThroughSeq: effectiveCovered,
        probeSeq: effectiveCovered + 1,
      },
    };
  }
  const mergedMessages = mergeMessagesBySeq(pageDurable, liveMessages);
  const mergedOlderCursor = minOlderCursor(view.live.olderCursor, page.olderCursor);
  const extendedEarlier =
    mergedOlderCursor !== view.live.olderCursor ||
    (liveOldest !== null ? pageOldest! < liveOldest : pageDurable.length > 0);
  const liveUnchanged =
    mergedOlderCursor === view.live.olderCursor && sameMessageRefs(mergedMessages, liveMessages);
  if (liveUnchanged) {
    const nextExpanded = view.expandedHistory || extendedEarlier;
    if (view.jumpedWindow === null && nextExpanded === view.expandedHistory) return view;
    return { ...view, expandedHistory: nextExpanded, jumpedWindow: null };
  }
  return {
    ...view,
    live: { ...view.live, messages: mergedMessages, olderCursor: mergedOlderCursor },
    expandedHistory: view.expandedHistory || extendedEarlier,
    jumpedWindow: null,
  };
}

/** Prepend an older history page to `jumpedWindow` when jumped, or to `live` otherwise. */
export function prependJumpedOlderPage<
  TSnapshot extends ThreadHistory<MessageIdentity>,
  TMessage extends MessageIdentity = TSnapshot["messages"][number],
>(
  view: ThreadView<TSnapshot, TMessage>,
  page: ThreadHistory<TMessage>,
): ThreadView<TSnapshot, TMessage> {
  if (view.live.threadId !== page.threadId) return view;
  const w = view.jumpedWindow;
  if (!w) {
    if (view.live.olderCursor == null) return view;
    const nextLive: TSnapshot = {
      ...view.live,
      messages: mergeMessagesById(
        applyImageSkips(view.live, page.messages),
        view.live.messages as readonly TMessage[],
      ),
      olderCursor: page.olderCursor,
    };
    return { ...view, live: nextLive, expandedHistory: true };
  }
  if (w.olderCursor == null) return view;
  const incoming = durableSortedMessages(applyImageSkips(view.live, page.messages));
  const messages = mergeMessagesBySeq(incoming, w.messages);
  return {
    ...view,
    jumpedWindow: {
      ...w,
      messages,
      olderCursor: page.olderCursor,
    },
  };
}

/**
 * Advance `jumpedWindow` forward with the next `around: { seq: jumpedWindow.probeSeq }` page.
 * Precondition: `page` is fetched at `jumpedWindow.probeSeq` so `coveredThroughSeq` certifies
 * contiguous server coverage from `probeSeq` through `coveredThroughSeq` (including hidden rows).
 * Once `coveredThroughSeq + 1` reaches `live`'s start, bridge the contiguous history into `live`
 * and clear `jumpedWindow`. Returns `view` reference-equal when the page made no forward progress
 * (stalled).
 */
export function appendJumpedNewerPage<
  TSnapshot extends ThreadHistory<MessageIdentity>,
  TMessage extends MessageIdentity = TSnapshot["messages"][number],
>(
  view: ThreadView<TSnapshot, TMessage>,
  page: ThreadHistory<TMessage> & { coveredThroughSeq?: number | null },
  coveredThroughSeq?: number | null,
): ThreadView<TSnapshot, TMessage> {
  const w = view.jumpedWindow;
  if (!w || view.live.threadId !== page.threadId) return view;
  const reported = coveredThroughSeq ?? page.coveredThroughSeq ?? null;
  const liveMessages = view.live.messages as readonly TMessage[];
  const pageDurable = durableSortedMessages(applyImageSkips(view.live, page.messages));
  const pageOldest = oldestDurableSeq(pageDurable);
  const pageNewest = newestDurableSeq(pageDurable);
  const overlapsWindow = pageOldest !== null && pageOldest <= w.coveredThroughSeq + 1;
  const inferredCovered =
    reported !== null
      ? overlapsWindow && pageNewest !== null
        ? Math.max(reported, pageNewest)
        : reported
      : overlapsWindow
        ? pageNewest
        : null;
  const nextCovered =
    inferredCovered !== null ? Math.max(w.coveredThroughSeq, inferredCovered) : w.coveredThroughSeq;
  const canAcceptForward =
    (reported !== null && nextCovered > w.coveredThroughSeq) || overlapsWindow;
  const forwardMessages = canAcceptForward
    ? pageDurable.filter(
        (message) => message.seq! > w.coveredThroughSeq && message.seq! <= nextCovered,
      )
    : [];
  const forwardNewest = newestDurableSeq(forwardMessages);
  const nextMessages =
    forwardMessages.length > 0 ? mergeMessagesBySeq(w.messages, forwardMessages) : w.messages;
  const nextNewerCursor =
    forwardNewest !== null ? Math.max(w.newerCursor, forwardNewest) : w.newerCursor;
  const nextProbeSeq = Math.max(w.probeSeq, nextCovered + 1, nextNewerCursor + 1);
  const liveOldest = oldestDurableSeq(liveMessages);
  const liveStart = liveStartBoundary(view.live);
  const bridgesLive = liveStart === null || nextCovered + 1 >= liveStart;

  if (bridgesLive) {
    const mergedMessages = mergeMessagesBySeq(nextMessages, liveMessages);
    const mergedOlderCursor = minOlderCursor(w.olderCursor, view.live.olderCursor);
    const windowOldest = oldestDurableSeq(nextMessages);
    const extendedEarlier =
      mergedOlderCursor !== view.live.olderCursor ||
      (liveOldest !== null
        ? windowOldest !== null && windowOldest < liveOldest
        : nextMessages.length > 0);
    return {
      ...view,
      live: { ...view.live, messages: mergedMessages, olderCursor: mergedOlderCursor },
      expandedHistory: view.expandedHistory || extendedEarlier,
      jumpedWindow: null,
    };
  }

  if (
    nextMessages === w.messages &&
    nextNewerCursor === w.newerCursor &&
    nextCovered === w.coveredThroughSeq &&
    nextProbeSeq === w.probeSeq
  ) {
    return view;
  }

  return {
    ...view,
    jumpedWindow: {
      ...w,
      messages: nextMessages,
      newerCursor: nextNewerCursor,
      coveredThroughSeq: nextCovered,
      probeSeq: nextProbeSeq,
    },
  };
}

/**
 * Reconcile a fresh server snapshot into a `ThreadView`: promotes `source` to `"live"`, retains
 * loaded live history when requested and contiguous (even while a `jumpedWindow` is open), and
 * keeps any open `jumpedWindow` decoupled (bridging it if `nextLive` now reaches it, or clearing
 * it if `nextLive` has no older cursor).
 */
export function reconcileThreadViewRefresh<
  TSnapshot extends ThreadHistory<MessageIdentity> & { cursor?: number },
  TMessage extends MessageIdentity = TSnapshot["messages"][number],
>(
  view: ThreadView<TSnapshot, TMessage> | null,
  recent: TSnapshot,
  preserveLoadedHistory: boolean | "always" = true,
): ThreadView<TSnapshot, TMessage> {
  if (!view || view.live.threadId !== recent.threadId) {
    return {
      live: recent,
      source: "live",
      expandedHistory: false,
      jumpedWindow: null,
    };
  }
  if (view.source === "live" && (view.live.cursor ?? -1) > (recent.cursor ?? -1)) {
    return view;
  }
  const keepHistory =
    ((preserveLoadedHistory === "always" && view.source === "live") ||
      (Boolean(preserveLoadedHistory) && view.expandedHistory)) &&
    canRetainPreviousHistory(view.live, recent);
  const nextLive = keepHistory
    ? {
        ...mergeThreadHistory(view.live, recent, true),
        olderCursor: minOlderCursor(view.live.olderCursor, recent.olderCursor),
      }
    : mergeThreadHistory(view.live, recent, false);
  const nextLiveOldest = oldestDurableSeq(nextLive.messages);
  const recentOldest = oldestDurableSeq(recent.messages);
  const nextExpanded =
    keepHistory &&
    (view.expandedHistory ||
      nextLive.olderCursor !== recent.olderCursor ||
      (nextLiveOldest !== null && (recentOldest === null || nextLiveOldest < recentOldest)));
  const w = view.jumpedWindow;
  if (!w) {
    return {
      live: nextLive,
      source: "live",
      expandedHistory: nextExpanded,
      jumpedWindow: null,
    };
  }
  const nextLiveMessages = nextLive.messages as readonly TMessage[];
  const nextLiveNewest = newestDurableSeq(nextLiveMessages);
  const nextLiveStart = liveStartBoundary(nextLive);
  if (
    nextLiveStart === null ||
    nextLive.olderCursor === null ||
    (view.source === "cached" && !canRetainPreviousHistory(view.live, recent))
  ) {
    return {
      live: nextLive,
      source: "live",
      expandedHistory: nextExpanded,
      jumpedWindow: null,
    };
  }
  const syncedWindowMessages = syncWindowMessagesFromRefresh(w.messages, nextLive);
  if (w.coveredThroughSeq + 1 >= nextLiveStart) {
    const windowOldest = oldestDurableSeq(syncedWindowMessages);
    if (nextLiveNewest !== null && windowOldest !== null && windowOldest > nextLiveNewest + 1) {
      return {
        live: nextLive,
        source: "live",
        expandedHistory: nextExpanded,
        jumpedWindow: null,
      };
    }
    const mergedMessages = mergeMessagesBySeq(syncedWindowMessages, nextLiveMessages);
    const mergedOlderCursor = minOlderCursor(w.olderCursor, nextLive.olderCursor);
    const extendedEarlier =
      mergedOlderCursor !== nextLive.olderCursor ||
      (nextLiveOldest !== null
        ? windowOldest !== null && windowOldest < nextLiveOldest
        : syncedWindowMessages.length > 0);
    return {
      live: { ...nextLive, messages: mergedMessages, olderCursor: mergedOlderCursor },
      source: "live",
      expandedHistory: nextExpanded || extendedEarlier,
      jumpedWindow: null,
    };
  }
  const nextWindow =
    syncedWindowMessages === w.messages ? w : { ...w, messages: syncedWindowMessages };
  return {
    live: nextLive,
    source: "live",
    expandedHistory: nextExpanded,
    jumpedWindow: nextWindow,
  };
}

export function newestDurableSeq(messages: readonly MessageIdentity[]): number | null {
  return messages.reduce<number | null>(
    (newest, message) =>
      isDurableMessage(message) && typeof message.seq === "number"
        ? Math.max(newest ?? message.seq, message.seq)
        : newest,
    null,
  );
}

export function oldestDurableSeq(messages: readonly MessageIdentity[]): number | null {
  return messages.reduce<number | null>(
    (oldest, message) =>
      isDurableMessage(message) && typeof message.seq === "number"
        ? Math.min(oldest ?? message.seq, message.seq)
        : oldest,
    null,
  );
}

export function applyThreadImageSkips<T extends MessageIdentity>(
  snapshot: ThreadHistory<T>,
  messages: readonly T[],
): readonly T[] {
  return applyImageSkips(snapshot, messages);
}

function durableSortedMessages<T extends MessageIdentity>(messages: readonly T[]): T[] {
  const byId = new Map<string, T>();
  for (const message of messages) {
    if (!isDurableMessage(message) || typeof message.seq !== "number") continue;
    byId.set(message.id, message);
  }
  return [...byId.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

function liveStartBoundary(live: ThreadHistory<MessageIdentity>): number | null {
  const oldest = oldestDurableSeq(live.messages);
  if (oldest === null) return live.olderCursor;
  if (live.olderCursor === null) return oldest;
  return Math.min(oldest, live.olderCursor);
}

function minOlderCursor(first: number | null, second: number | null): number | null {
  if (first === null || second === null) return null;
  return Math.min(first, second);
}

function sameMessageRefs<T>(first: readonly T[], second: readonly T[]): boolean {
  return first.length === second.length && first.every((item, index) => item === second[index]);
}

function canRetainPreviousHistory<TMessage extends MessageIdentity>(
  previous: ThreadHistory<TMessage>,
  recent: ThreadHistory<TMessage>,
): boolean {
  const recentOldest = oldestDurableSeq(recent.messages);
  if (recentOldest === null || recent.olderCursor === null) return false;
  const prevNewest = newestDurableSeq(previous.messages);
  if (prevNewest === null) return false;
  return recent.olderCursor <= prevNewest + 1 || recentOldest <= prevNewest + 1;
}

function syncWindowMessagesFromRefresh<TMessage extends MessageIdentity>(
  windowMessages: readonly TMessage[],
  nextLive: ThreadHistory<MessageIdentity>,
): readonly TMessage[] {
  const byId = new Map(nextLive.messages.map((message) => [message.id, message as TMessage]));
  let changed = false;
  const replaced = windowMessages.map((message) => {
    const incoming = byId.get(message.id);
    if (!incoming || incoming === message) return message;
    changed = true;
    return typeof incoming.seq === "number" || typeof message.seq !== "number"
      ? incoming
      : { ...incoming, seq: message.seq };
  });
  const skipped = applyImageSkips(nextLive, changed ? replaced : windowMessages);
  if (!changed && sameMessageRefs(skipped, windowMessages)) return windowMessages;
  return skipped;
}

function applyImageSkips<T extends MessageIdentity>(
  snapshot: ThreadHistory<MessageIdentity>,
  messages: readonly T[],
): readonly T[] {
  const skips = snapshot.skippedImageIds;
  if (!skips) return messages;
  return messages.map((message) => {
    if (!message.blocks || !Object.hasOwn(skips, message.id)) return message;
    const skipped = new Set(skips[message.id]);
    let changed = false;
    const blocks = message.blocks.map((block) => {
      if (block.kind !== "image" || block.skipModel || !skipped.has(block.artifactId)) return block;
      changed = true;
      return { ...block, skipModel: true as const };
    });
    return changed ? { ...message, blocks } : message;
  });
}

/**
 * Union by id (incoming wins, retaining a prior numeric seq when incoming omits it), ordered by
 * seq; live messages without a seq stay last.
 */
function mergeMessagesBySeq<T extends MessageIdentity>(
  current: readonly T[],
  incoming: readonly T[],
): T[] {
  const currentById = new Map(current.map((message) => [message.id, message]));
  const incomingIds = new Set(incoming.map((message) => message.id));
  const mergedIncoming = incoming.map((message) => {
    if (typeof message.seq === "number") return message;
    const prior = currentById.get(message.id);
    return prior && typeof prior.seq === "number" ? { ...message, seq: prior.seq } : message;
  });
  const merged = [...current.filter((message) => !incomingIds.has(message.id)), ...mergedIncoming];
  return [
    ...merged
      .filter((message) => typeof message.seq === "number")
      .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)),
    ...merged.filter((message) => typeof message.seq !== "number"),
  ];
}

export function mergeMessagePages<T extends MessageIdentity>(
  previous: readonly T[],
  recent: readonly T[],
): T[] {
  const firstRecentSeq = recent.reduce<number | null>((first, message) => {
    if (!isDurableMessage(message) || typeof message.seq !== "number") return first;
    return Math.min(first ?? message.seq, message.seq);
  }, null);
  const retained =
    firstRecentSeq === null
      ? []
      : previous.filter(
          (message) =>
            isDurableMessage(message) &&
            typeof message.seq === "number" &&
            message.seq < firstRecentSeq,
        );
  return mergeMessagesById(retained, recent);
}

export function mergeMessagesById<T extends { id: string }>(
  first: readonly T[],
  second: readonly T[],
): T[] {
  const seen = new Set<string>();
  return [...first, ...second].filter((message) => {
    if (seen.has(message.id)) return false;
    seen.add(message.id);
    return true;
  });
}

export function upsertMessageById<T extends { id: string }>(messages: readonly T[], next: T): T[] {
  const index = messages.findIndex((message) => message.id === next.id);
  if (index < 0) return [...messages, next];
  const updated = [...messages];
  updated[index] = next;
  return updated;
}

function isDurableMessage(message: { id: string }): boolean {
  return !message.id.startsWith("progress:") && !message.id.startsWith("subagent:");
}
