import type { DividerCandidate, ReadBoundary, UnreadJumpPillState } from "@rakazo/core";
import { HIDDEN_UNREAD_JUMP_PILL, resolveUnreadJumpPill } from "@rakazo/core";
import type { RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useEventListener } from "../../../lib/use-event-listener";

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

/**
 * Tracks the floating unread jump pill for the open visit: waits until cached snapshots,
 * first-frame tail folding, and active jump/initial scrolls settle, dismisses permanently for the
 * visit once the divider enters the viewport or a jump lands, and delegates in/cross-page jumps.
 */
export function useUnreadJump({
  scrollRef,
  readBoundary,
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
  const [dismissedVisit, setDismissedVisit] = useState<number | null>(null);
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
  const dismissed = visit !== null && dismissedVisit === visit;
  const jumping = visit !== null && jumpingVisit === visit;
  const waitingForLayout = showTail || scrollRequestActive || viewingCachedSnapshot;
  const measureKey =
    visit !== null && unreadDividerId !== null ? `${visit}:${unreadDividerId}` : null;

  const measureDivider = useCallback(() => {
    if (waitingForLayout || dismissed || measureKey === null || visit === null) return;
    const scrollEl = scrollRef.current;
    const dividerEl = scrollEl?.querySelector<HTMLElement>('[data-testid="unread-divider"]');
    const inViewport = Boolean(
      scrollEl && dividerEl && isUnreadDividerInViewport(scrollEl, dividerEl),
    );
    if (inViewport) {
      setDismissedVisit(visit);
      setMeasuredInViewport({ key: measureKey, visible: true });
    } else {
      setMeasuredInViewport((prev) =>
        prev?.key === measureKey && !prev.visible ? prev : { key: measureKey, visible: false },
      );
    }
  }, [dismissed, measureKey, scrollRef, visit, waitingForLayout]);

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
          entries.some((e) => e.isIntersecting) &&
          isUnreadDividerInViewport(scrollEl, dividerEl)
        ) {
          setDismissedVisit(visit);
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
  }, [dismissed, measureKey, scrollRef, visibleMessages, visit, waitingForLayout]);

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
    if (!pill.visible || !pill.targetMessageId || visit === null || jumping) return;
    const targetVisit = visit;
    if (pill.mode === "in-page") {
      setDismissedVisit(targetVisit);
      void onJumpToUnread?.("in-page", pill.targetMessageId);
      return;
    }
    setJumpingVisit(targetVisit);
    void Promise.resolve(onJumpToUnread?.("cross-page", pill.targetMessageId)).then((landed) => {
      if (!mountedRef.current) return;
      setJumpingVisit((current) => (current === targetVisit ? null : current));
      if (landed !== false) setDismissedVisit(targetVisit);
    });
  }, [jumping, onJumpToUnread, pill.mode, pill.targetMessageId, pill.visible, visit]);

  return { pill, jump, jumping };
}
