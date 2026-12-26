import { useLingui } from "@lingui/react/macro";
import { selectionPlacement } from "@rakazo/core/page-review";
import { Button, cn } from "@rakazo/ui-web";
import { TextQuote } from "lucide-react";
import type { RefObject } from "react";
import { memo, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isDetachedRange } from "../../../lib/chat/quote-selection";
import { desktopBridge } from "../../../lib/platform/desktop";
import { useEventListener } from "../../../lib/use-event-listener";
import { isApplePlatform, quoteShortcutLabel } from "../shell-shortcuts";

/**
 * Floating Quote action anchored to the selection's bounding rect. Measures
 * itself after mount so it can flip below the selection when there is no room
 * above and stay clamped inside the viewport; re-anchors on scroll/resize.
 */
export const QuoteSelectionButton = memo(function QuoteSelectionButton({
  range,
  floatingHeader,
  scrollRef,
  onQuote,
}: {
  range: Range;
  floatingHeader: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  onQuote: () => void;
}) {
  const { t } = useLingui();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [placement, setPlacement] = useState<{
    top: number;
    left: number;
    above: boolean;
  } | null>(null);

  const update = () => {
    if (isDetachedRange(range)) {
      setPlacement(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    const scroller = scrollRef.current;
    if (!scroller) return;
    const viewport = scroller.getBoundingClientRect();
    const covered = floatingHeader
      ? Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0
      : 0;
    const visibleTop = viewport.top + covered;
    if (rect.bottom <= visibleTop || rect.top >= viewport.bottom) {
      setPlacement(null);
      return;
    }
    const width = buttonRef.current?.offsetWidth ?? 0;
    const height = buttonRef.current?.offsetHeight ?? 0;
    setPlacement(
      selectionPlacement(rect, width, height, window.innerWidth, visibleTop, viewport.bottom),
    );
  };
  useLayoutEffect(update, [range]);
  useEventListener(window, "resize", update);
  // Scroll doesn't bubble — listen on the capture phase to catch any scroller.
  useEventListener(window, "scroll", update, { capture: true, passive: true });

  return createPortal(
    // The wrapper owns the offset so the button's pressed nudge cannot move it.
    <div
      data-quote-selection
      style={placement ? { top: placement.top, left: placement.left } : { visibility: "hidden" }}
      className={cn(
        "fixed z-50 -translate-x-1/2",
        placement?.above === false ? "translate-y-0" : "-translate-y-full",
      )}
    >
      <Button
        ref={buttonRef}
        variant="floating"
        size="sm"
        data-testid="quote-selection"
        onMouseDown={(event) => {
          // Keep the highlight alive until the click commits the quote.
          event.preventDefault();
          event.stopPropagation();
        }}
        onClick={onQuote}
        className="px-3 shadow-md"
      >
        <TextQuote strokeWidth={2} />
        {t`Cite`}
        <span className="hidden text-label text-muted-foreground pointer-fine:inline">
          {quoteShortcutLabel({ desktop: Boolean(desktopBridge()), apple: isApplePlatform() })}
        </span>
      </Button>
    </div>,
    document.body,
  );
});
