import type { ThreadMessage } from "@rakazo/contracts";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  isDetachedRange,
  lastSelectedText,
  quoteDraftForSelection,
} from "../../../lib/chat/quote-selection";
import { useEventListener } from "../../../lib/use-event-listener";
import { isEditableTarget } from "../shell-shortcuts";

type QuoteDraft = {
  message: ThreadMessage;
  text: string;
  range: Range;
  /** The range's text when armed: a rewrite that removes one endpoint moves it without collapsing. */
  rangeText: string;
};

/** Tracks text selections inside transcript messages to arm the floating Quote pill and shortcut. */
export function useQuoteSelection({
  messages,
  messageById,
  onQuote,
  onQuoteShortcutChange,
  onMouseUp,
}: {
  messages: readonly ThreadMessage[];
  messageById: ReadonlyMap<string, ThreadMessage>;
  onQuote: (message: ThreadMessage, quote: string) => void;
  onQuoteShortcutChange?: (handler: (() => boolean) | null) => void;
  onMouseUp?: () => void;
}) {
  const [quoteDraft, setQuoteDraft] = useState<QuoteDraft | null>(null);
  const selectingWithMouse = useRef(false);

  const applyQuote = useCallback(() => {
    const selection = window.getSelection();
    if (
      !quoteDraft ||
      !selection ||
      selection.isCollapsed ||
      !selection.rangeCount ||
      isDetachedRange(quoteDraft.range) ||
      quoteDraft.range.toString() !== quoteDraft.rangeText
    ) {
      return false;
    }
    const range = selection.getRangeAt(0);
    if (
      range.compareBoundaryPoints(Range.START_TO_START, quoteDraft.range) !== 0 ||
      range.compareBoundaryPoints(Range.END_TO_END, quoteDraft.range) !== 0
    ) {
      return false;
    }
    // Clear the selection first: onQuote focuses the composer, and clearing afterwards drops its caret.
    selection.removeAllRanges();
    onQuote(quoteDraft.message, quoteDraft.text);
    setQuoteDraft(null);
    return true;
  }, [onQuote, quoteDraft]);

  useLayoutEffect(() => {
    onQuoteShortcutChange?.(
      quoteDraft ? () => !isEditableTarget(document.activeElement) && applyQuote() : null,
    );
    return () => onQuoteShortcutChange?.(null);
  }, [onQuoteShortcutChange, applyQuote, quoteDraft]);

  // A streaming edit can replace the selected nodes without firing selectionchange: replacing
  // both endpoints collapses the range, replacing one moves it; the pill must not keep its
  // stale placement either way.
  useLayoutEffect(() => {
    setQuoteDraft((prev) =>
      prev && (isDetachedRange(prev.range) || prev.range.toString() !== prev.rangeText)
        ? null
        : prev,
    );
  }, [messages]);

  const evaluateSelection = useCallback(() => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      setQuoteDraft(null);
      return;
    }
    const range = selection.getRangeAt(0);
    const contentOf = (node: Node) =>
      (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
        "[data-quote-message-id]",
      ) ?? null;
    const startContent = contentOf(range.startContainer);
    const endContent = contentOf(lastSelectedText(range));
    // selection.toString() serializes the whole range (a Ctrl+A transcript is
    // unbounded), so it only runs once both endpoints sit in one message.
    const draft = quoteDraftForSelection(
      {
        startContent,
        endContent,
        text: startContent && startContent === endContent ? selection.toString() : "",
      },
      messageById,
    );
    setQuoteDraft((prev) => {
      if (!draft) return null;
      // Repeat firings for an unchanged selection reuse the draft so the
      // transcript isn't re-rendered by every unrelated selection event. A
      // moved selection (e.g. keyboard-selecting a second occurrence of the
      // same text) must carry its new Range — the pill anchors to it.
      if (
        prev &&
        prev.message === draft.message &&
        prev.text === draft.text &&
        prev.range.compareBoundaryPoints(Range.START_TO_START, range) === 0 &&
        prev.range.compareBoundaryPoints(Range.END_TO_END, range) === 0
      ) {
        return prev;
      }
      return { ...draft, range, rangeText: range.toString() };
    });
  }, [messageById]);

  // Keyboard and assistive-tech selections never reach a mouseup, so the pill
  // lifecycle listens on selectionchange; the mouse flag keeps it hidden while
  // a drag is still in flight.
  useEventListener(
    document,
    "mousedown",
    (event) => {
      selectingWithMouse.current = true;
      if ((event.target as Element | null)?.closest?.("[data-quote-selection]")) return;
      setQuoteDraft(null);
    },
    true,
  );
  useEventListener(
    document,
    "mouseup",
    () => {
      selectingWithMouse.current = false;
      onMouseUp?.();
      evaluateSelection();
    },
    true,
  );
  useEventListener(document, "selectionchange", () => {
    if (!selectingWithMouse.current) evaluateSelection();
  });
  // On window, so a handler on document (the phone drawer closing) consumes the key first.
  useEventListener(window, "keydown", (event) => {
    if (event.key === "Escape" && !event.defaultPrevented) setQuoteDraft(null);
  });
  // A drag that ends outside the window never fires document mouseup; reset
  // the flag on blur so keyboard selections keep working afterwards.
  useEventListener(window, "blur", () => {
    selectingWithMouse.current = false;
  });

  return { quoteDraft, applyQuote };
}
