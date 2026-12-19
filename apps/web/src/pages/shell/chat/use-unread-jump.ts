import type { DividerCandidate, ReadBoundary, UnreadJumpPillState } from "@rakazo/core";
import { HIDDEN_UNREAD_JUMP_PILL, resolveUnreadJumpPill } from "@rakazo/core";
import type { RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useEventListener } from "../../../lib/use-event-listener";
import type { LandedJump } from "./use-message-jump";

function unreadTopInset(scrollElement: HTMLElement, viewHeight: number): number {
  const scrollPaddingTop = Number.parseFloat(getComputedStyle(scrollElement).scrollPaddingTop) || 0;
  return Math.min(viewHeight * 0.25, scrollPaddingTop * 0.5);
}

/**
 * Whether `[data-testid="unread-divider"]` sits inside the readable bounds of `scrollElement`,
 * accounting for the blurred top header fade when a scroll-padding clearance is applied.
 */
function isUnreadDividerInViewport(
  scrollElement: HTMLElement,
  dividerElement: HTMLElement,
): boolean {
  const containerRect = scrollElement.getBoundingClientRect();
  const dividerRect = dividerElement.getBoundingClientRect();
  const viewHeight = containerRect.height || scrollElement.clientHeight;
  if (viewHeight <= 0) return false;
  const viewTop = containerRect.top ?? 0;
  const viewBottom = containerRect.height > 0 ? containerRect.bottom : viewTop + viewHeight;
  const topInset = unreadTopInset(scrollElement, viewHeight);
  const divTop = dividerRect.top ?? 0;
  const divBottom =
    dividerRect.bottom ?? divTop + (dividerRect.height || dividerElement.offsetHeight || 1);
  return divBottom > viewTop + topInset && divTop < viewBottom;
}

export type UnreadJumpHandler =
  | ((
      mode: "in-page" | "cross-page",
      targetMessageId: string,
    ) => Promise<boolean | undefined> | boolean | undefined)
  | ((mode: "in-page" | "cross-page", targetMessageId: string) => void);

type VisitTargetSet = {
  visit: number | null;
  ids: ReadonlySet<string>;
  lastNonce: number | null;
};

function advanceLandedTargets(
  current: VisitTargetSet,
  activeVisit: number | null,
  landedJump: LandedJump | null | undefined,
): VisitTargetSet {
  let base = current;
  if (activeVisit !== current.visit) {
    // Adopt targets recorded before the first visit number arrived (standalone callers without
    // readVisit), otherwise reset for the new visit while keeping lastNonce so an earlier visit's
    // jump is never re-recorded.
    const adoptPending = current.visit === null && activeVisit !== null;
    base = {
      visit: activeVisit,
      ids: adoptPending ? current.ids : new Set(),
      lastNonce: current.lastNonce,
    };
  }
  if (landedJump && landedJump.nonce !== base.lastNonce) {
    const ids = new Set(base.ids);
    for (const id of landedJump.ids) ids.add(id);
    return { visit: base.visit, ids, lastNonce: landedJump.nonce };
  }
  return base;
}

function isPromiseLike(value: unknown): value is PromiseLike<boolean | undefined> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    "then" in value &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Tracks the floating unread jump pill for the open visit: waits until cached snapshots,
 * first-frame tail folding, and active jump scrolls settle, separates visit-wide explicit
 * dismissal (confirmed unread jump) from per-visit seen divider IDs and landed jump targets
 * so a provisional divider never suppresses an earlier boundary while a confirmed jump to the
 * unread target stays dismissed even if `markRead` resolves after returning to latest.
 */
export function useUnreadJump({
  scrollRef,
  readBoundary,
  readVisit,
  rawFirstUnreadMessageId,
  landedJump,
  visibleMessages,
  olderCursor,
  unreadDividerId,
  viewingJumpedWindow,
  viewingCachedSnapshot = false,
  showTail,
  scrollRequestActive,
  meId,
  onJumpToUnread,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  readBoundary: ReadBoundary | null;
  readVisit?: number | null;
  rawFirstUnreadMessageId?: string | null;
  landedJump?: LandedJump | null;
  visibleMessages: readonly DividerCandidate[];
  olderCursor: number | null;
  unreadDividerId: string | null;
  viewingJumpedWindow: boolean;
  viewingCachedSnapshot?: boolean;
  showTail: boolean;
  scrollRequestActive: boolean;
  meId?: string;
  onJumpToUnread?: UnreadJumpHandler;
}) {
  const [explicitDismissedVisit, setExplicitDismissedVisit] = useState<number | null>(null);
  const [seenDividers, setSeenDividers] = useState<{
    visit: number;
    ids: ReadonlySet<string>;
  } | null>(null);
  const [jumpingVisit, setJumpingVisit] = useState<number | null>(null);
  const [measuredInViewport, setMeasuredInViewport] = useState<{
    key: string;
    visible: boolean;
  } | null>(null);
  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const visit = readBoundary?.visit ?? null;
  const activeVisit = readVisit ?? visit;
  const [landedTargets, setLandedTargets] = useState<VisitTargetSet>(() =>
    advanceLandedTargets(
      { visit: activeVisit, ids: new Set(), lastNonce: null },
      activeVisit,
      landedJump,
    ),
  );
  const effectiveLandedTargets = advanceLandedTargets(landedTargets, activeVisit, landedJump);
  if (effectiveLandedTargets !== landedTargets) {
    setLandedTargets(effectiveLandedTargets);
  }

  const recordSeenDivider = useCallback(
    (targetVisit: number, dividerId: string, rawId?: string | null) => {
      setSeenDividers((current) => {
        const sameVisit = current?.visit === targetVisit;
        const hasDivider = sameVisit && current.ids.has(dividerId);
        const hasRaw = !rawId || (sameVisit && current.ids.has(rawId));
        if (hasDivider && hasRaw) return current;
        const next = sameVisit ? new Set(current.ids) : new Set<string>();
        next.add(dividerId);
        if (rawId) next.add(rawId);
        return { visit: targetVisit, ids: next };
      });
    },
    [],
  );

  const explicitlyDismissed = visit !== null && explicitDismissedVisit === visit;
  const seenDividerIds = visit !== null && seenDividers?.visit === visit ? seenDividers.ids : null;
  const landedTargetIds =
    visit !== null && effectiveLandedTargets.visit === visit ? effectiveLandedTargets.ids : null;
  const isTargetDismissed = (id: string | null | undefined): boolean =>
    typeof id === "string" &&
    (Boolean(seenDividerIds?.has(id)) || Boolean(landedTargetIds?.has(id)));
  const dismissed =
    explicitlyDismissed ||
    isTargetDismissed(unreadDividerId) ||
    isTargetDismissed(readBoundary?.firstUnreadMessageId) ||
    isTargetDismissed(rawFirstUnreadMessageId);
  const jumping = visit !== null && jumpingVisit === visit;
  const waitingForLayout = showTail || scrollRequestActive || viewingCachedSnapshot;
  const measureKey =
    visit !== null && unreadDividerId !== null ? `${visit}:${unreadDividerId}` : null;
  const matchingRawId =
    typeof rawFirstUnreadMessageId === "string" &&
    readBoundary?.firstUnreadMessageId === unreadDividerId
      ? rawFirstUnreadMessageId
      : null;

  const measureDivider = useCallback(() => {
    if (
      waitingForLayout ||
      dismissed ||
      measureKey === null ||
      visit === null ||
      unreadDividerId === null
    ) {
      return;
    }
    const scrollEl = scrollRef.current;
    const dividerEl = scrollEl?.querySelector<HTMLElement>('[data-testid="unread-divider"]');
    const inViewport = Boolean(
      scrollEl && dividerEl && isUnreadDividerInViewport(scrollEl, dividerEl),
    );
    if (inViewport) {
      recordSeenDivider(visit, unreadDividerId, matchingRawId);
      setMeasuredInViewport({ key: measureKey, visible: true });
    } else {
      setMeasuredInViewport((prev) =>
        prev?.key === measureKey && !prev.visible ? prev : { key: measureKey, visible: false },
      );
    }
  }, [
    dismissed,
    matchingRawId,
    measureKey,
    recordSeenDivider,
    scrollRef,
    unreadDividerId,
    visit,
    waitingForLayout,
  ]);

  useLayoutEffect(() => {
    measureDivider();
  }, [measureDivider, visibleMessages]);

  useEventListener(
    document,
    "scroll",
    (event) => {
      if (event.target === scrollRef.current) measureDivider();
    },
    true,
  );

  useEffect(() => {
    if (
      waitingForLayout ||
      dismissed ||
      measureKey === null ||
      visit === null ||
      unreadDividerId === null ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const scrollEl = scrollRef.current;
    const dividerEl = scrollEl?.querySelector<HTMLElement>('[data-testid="unread-divider"]');
    if (!scrollEl || !dividerEl) return;
    const viewHeight = scrollEl.getBoundingClientRect().height || scrollEl.clientHeight;
    const topInset = viewHeight > 0 ? Math.round(unreadTopInset(scrollEl, viewHeight)) : 0;
    const observer = new IntersectionObserver(
      (entries) => {
        if (
          entries.some((entry) => entry.isIntersecting) &&
          isUnreadDividerInViewport(scrollEl, dividerEl)
        ) {
          recordSeenDivider(visit, unreadDividerId, matchingRawId);
        }
      },
      {
        root: scrollEl,
        rootMargin: topInset > 0 ? `-${topInset}px 0px 0px 0px` : undefined,
        threshold: [0, 0.1, 1],
      },
    );
    observer.observe(dividerEl);
    return () => observer.disconnect();
  }, [
    dismissed,
    matchingRawId,
    measureKey,
    recordSeenDivider,
    scrollRef,
    unreadDividerId,
    visibleMessages,
    visit,
    waitingForLayout,
  ]);

  const dividerVisibleInViewport =
    measureKey !== null &&
    (measuredInViewport?.key === measureKey ? measuredInViewport.visible : true);

  const pill: UnreadJumpPillState = waitingForLayout
    ? HIDDEN_UNREAD_JUMP_PILL
    : resolveUnreadJumpPill({
        readBoundary,
        visibleMessages,
        olderCursor,
        dividerVisibleInViewport,
        viewingJumpedWindow,
        dismissed,
        meId,
      });

  const jump = useCallback(() => {
    if (!pill.visible || !pill.targetMessageId || visit === null || jumping || !onJumpToUnread)
      return;
    const targetVisit = visit;
    const targetMessageId = pill.targetMessageId;
    const mode = pill.mode;
    let result: unknown;
    try {
      result = onJumpToUnread(mode, targetMessageId);
    } catch {
      return;
    }
    if (isPromiseLike(result)) {
      setJumpingVisit(targetVisit);
      void Promise.resolve(result).then(
        (landed) => {
          if (!mountedRef.current) return;
          setJumpingVisit((current) => (current === targetVisit ? null : current));
          if (landed !== false) setExplicitDismissedVisit(targetVisit);
        },
        () => {
          if (!mountedRef.current) return;
          setJumpingVisit((current) => (current === targetVisit ? null : current));
        },
      );
      return;
    }
    if (result !== false) setExplicitDismissedVisit(targetVisit);
  }, [jumping, onJumpToUnread, pill.mode, pill.targetMessageId, pill.visible, visit]);

  return { pill, jump, jumping };
}
