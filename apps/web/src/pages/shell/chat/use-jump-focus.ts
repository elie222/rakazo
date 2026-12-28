import { useEventListener } from "../../../lib/use-event-listener";

/** Moves the focus to a row a jump reached, without making the row a tab stop. */
export function focusJumpRow(row: HTMLElement) {
  row.tabIndex = -1;
  row.focus({ preventScroll: true });
}

/** A row a jump focused is focusable only while it holds the focus, so a click never takes it. */
export function useJumpFocusCleanup() {
  useEventListener(document, "focusout", ({ target }) => {
    if (target instanceof HTMLElement && target.dataset.messageId)
      target.removeAttribute("tabindex");
  });
}
