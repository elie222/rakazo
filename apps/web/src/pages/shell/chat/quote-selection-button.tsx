import { useLingui } from "@lingui/react/macro";
import { Button, cn } from "@rakazo/ui-web";
import { TextQuote } from "lucide-react";
import { memo, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isDetachedRange } from "../../../lib/chat/quote-selection";
import { desktopBridge } from "../../../lib/platform/desktop";
import { useEventListener } from "../../../lib/use-event-listener";
import { isApplePlatform, quoteShortcutLabel } from "../shell-shortcuts";

export const QuoteSelectionButton = memo(function QuoteSelectionButton({
  range,
  onQuote,
}: {
  range: Range;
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
    const width = buttonRef.current?.offsetWidth ?? 0;
    const height = buttonRef.current?.offsetHeight ?? 0;
    const above = rect.top >= height + 8;
    setPlacement({
      top: above ? rect.top - 8 : rect.bottom + 8,
      left: Math.min(
        Math.max(rect.left + rect.width / 2, width / 2 + 8),
        window.innerWidth - width / 2 - 8,
      ),
      above,
    });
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
        {t`Reply`}
        <span className="hidden text-label text-muted-foreground pointer-fine:inline">
          {quoteShortcutLabel({ desktop: Boolean(desktopBridge()), apple: isApplePlatform() })}
        </span>
      </Button>
    </div>,
    document.body,
  );
});

export function useQuoteSelectionEvents(
  evaluateSelection: () => void,
  followIfNearEnd: () => void,
  clearSelection: () => void,
) {
  const selectingWithMouse = useRef(false);
  // Keyboard and assistive-tech selections never reach a mouseup, so the pill
  // lifecycle listens on selectionchange; the mouse flag keeps it hidden while
  // a drag is still in flight.
  useEventListener(
    document,
    "mousedown",
    (event) => {
      selectingWithMouse.current = true;
      if ((event.target as Element | null)?.closest?.("[data-quote-selection]")) return;
      clearSelection();
    },
    true,
  );
  useEventListener(
    document,
    "mouseup",
    () => {
      selectingWithMouse.current = false;
      // Clicks and selection drags end here even when released over the composer.
      followIfNearEnd();
      evaluateSelection();
    },
    true,
  );
  useEventListener(document, "selectionchange", () => {
    if (!selectingWithMouse.current) evaluateSelection();
  });
  // On window, so a handler on document (the phone drawer closing) consumes the key first.
  useEventListener(window, "keydown", (event) => {
    if (event.key === "Escape" && !event.defaultPrevented) clearSelection();
  });
  // A drag that ends outside the window never fires document mouseup; reset
  // the flag on blur so keyboard selections keep working afterwards.
  useEventListener(window, "blur", () => {
    selectingWithMouse.current = false;
  });
}
