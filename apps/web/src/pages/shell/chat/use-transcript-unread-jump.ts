import { useLingui } from "@lingui/react/macro";
import type { ThreadMessage } from "@rakazo/contracts";
import type { UnreadJumpOutcome } from "@rakazo/core";
import { unreadJumpTarget } from "@rakazo/core";
import { toast } from "@rakazo/ui-web";
import type { RefObject } from "react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { errorText } from "../../../lib/query/user-error";
import { useEventListener } from "../../../lib/use-event-listener";

/** Briefly highlights a jumped-to message row, respecting reduced-motion preferences. */
export function highlightMessageRow(target: Element) {
  if (typeof target.animate !== "function") return;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  target.animate(
    reducedMotion
      ? [{ backgroundColor: "var(--muted)" }, { backgroundColor: "var(--muted)" }]
      : [
          { backgroundColor: "transparent" },
          { backgroundColor: "var(--muted)" },
          { backgroundColor: "transparent" },
        ],
    { duration: 1200 },
  );
}

/**
 * Tracks whether the open chat's first unread message sits off-screen above the viewport and
 * handles jumping to it on the current page or across unloaded older pages.
 */
export function useTranscriptUnreadJump({
  scrollRef,
  shownMessages,
  unreadAfterSeq,
  olderCursor,
  newerCursor,
  showingCached,
  meId,
  unreadVisit,
  showTail,
  lineOf,
  onJumpToUnread,
  onScrollToLocalTarget,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  shownMessages: readonly ThreadMessage[];
  unreadAfterSeq: number | null;
  olderCursor: number | null;
  newerCursor: number | null;
  /** True while rendering a stale cached snapshot before the live fetch arrives. */
  showingCached: boolean;
  meId?: string;
  unreadVisit: number;
  showTail: boolean;
  lineOf: ReadonlyMap<string, string>;
  onJumpToUnread?: () => Promise<UnreadJumpOutcome>;
  onScrollToLocalTarget: (anchor: HTMLElement, row: HTMLElement | null) => void;
}) {
  const { t } = useLingui();
  const [dismissedVisit, setDismissedVisit] = useState<number | null>(null);
  const [unreadAbove, setUnreadAbove] = useState(false);
  const [jumpingVisit, setJumpingVisit] = useState<number | null>(null);
  const jumpingRef = useRef<number | null>(null);

  const unreadDismissed = dismissedVisit === unreadVisit;
  const rawUnreadTarget = showingCached
    ? ({ kind: "none" } as const)
    : unreadJumpTarget(shownMessages, unreadAfterSeq, olderCursor, meId);
  const unreadTarget = unreadDismissed ? ({ kind: "none" } as const) : rawUnreadTarget;
  const unreadTargetMessageId =
    rawUnreadTarget.kind === "message" ? rawUnreadTarget.messageId : null;

  const checkUnreadVisibility = useCallback(() => {
    if (showingCached || newerCursor != null || unreadTarget.kind !== "message" || showTail) {
      setUnreadAbove(false);
      return;
    }
    const element = scrollRef.current;
    const anchor = element?.querySelector<HTMLElement>("[data-unread-target]");
    if (!element || !anchor) return;
    const containerRect = element.getBoundingClientRect();
    if (containerRect.height <= 0 && element.clientHeight <= 0) return;
    const topClearance = Number.parseFloat(getComputedStyle(element).scrollPaddingTop) || 0;
    const topEdge = containerRect.top + topClearance;
    const anchorRect = anchor.getBoundingClientRect();
    if (anchorRect.top < topEdge - 1) {
      setUnreadAbove(true);
    } else if (anchorRect.top <= containerRect.bottom) {
      setUnreadAbove(false);
      setDismissedVisit(unreadVisit);
    } else {
      setUnreadAbove(false);
    }
  }, [showingCached, newerCursor, unreadTarget.kind, showTail, scrollRef, unreadVisit]);

  useLayoutEffect(() => {
    checkUnreadVisibility();
  }, [checkUnreadVisibility, shownMessages, unreadTargetMessageId]);

  useEventListener(window, "resize", checkUnreadVisibility);

  const jumpingToUnread = jumpingVisit === unreadVisit;
  const showUnreadPill =
    !showingCached &&
    newerCursor == null &&
    !unreadDismissed &&
    (unreadTarget.kind === "older-page" || (unreadTarget.kind === "message" && unreadAbove));

  const handleJumpToUnread = useCallback(async () => {
    if (unreadTarget.kind === "none" || jumpingRef.current === unreadVisit) return;
    if (unreadTarget.kind === "message") {
      setDismissedVisit(unreadVisit);
      setUnreadAbove(false);
      const element = scrollRef.current;
      const targetId = lineOf.get(unreadTarget.messageId) ?? unreadTarget.messageId;
      const row =
        element?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(targetId)}"]`) ?? null;
      const anchor = element?.querySelector<HTMLElement>("[data-unread-target]") ?? row;
      if (element && anchor) onScrollToLocalTarget(anchor, row);
      return;
    }
    if (!onJumpToUnread) return;
    const visit = unreadVisit;
    jumpingRef.current = visit;
    setJumpingVisit(visit);
    try {
      const outcome = await onJumpToUnread();
      if (outcome === "landed" || outcome === "empty") {
        setDismissedVisit(visit);
        setUnreadAbove(false);
      }
    } catch (error) {
      toast.error(errorText(error, t`Could not open message`));
    } finally {
      if (jumpingRef.current === visit) jumpingRef.current = null;
      setJumpingVisit((current) => (current === visit ? null : current));
    }
  }, [unreadTarget, unreadVisit, scrollRef, lineOf, onScrollToLocalTarget, onJumpToUnread, t]);

  return {
    unreadTargetMessageId,
    showUnreadPill,
    jumpingToUnread,
    checkUnreadVisibility,
    handleJumpToUnread,
  };
}
