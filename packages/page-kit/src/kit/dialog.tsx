import type { ReactNode } from "react";
import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { useWords } from "./labels.js";

/** A panel over the page for one task. Only the close button and Escape close it, so a stray tap
 * never loses what someone typed. */
export function Dialog({
  open = false,
  title,
  onClose,
  children,
}: {
  open?: boolean;
  title?: string;
  onClose?: () => void;
  children?: ReactNode;
}) {
  if (open !== true || typeof document === "undefined") return null;
  const dialog = (
    <DialogPanel title={typeof title === "string" ? title : ""} onClose={onClose}>
      {children}
    </DialogPanel>
  );
  // Outside the page's own layout, whose grids and sections style their direct children.
  return createPortal(dialog, document.body);
}

function DialogPanel({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose?: () => void;
  children?: ReactNode;
}) {
  const words = useWords();
  const id = useId();
  const panel = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = panel.current;
    if (typeof element?.showModal !== "function") element?.setAttribute("open", "");
    else if (!element.open) element.showModal();
    // Else the close button takes the focus, and its ring, as the panel opens.
    element?.focus();
    return () => element?.close?.();
  }, []);
  return (
    <dialog
      ref={panel}
      tabIndex={-1}
      className="rk-dialog"
      lang={words.intl}
      dir={words.dir}
      aria-labelledby={id}
      onCancel={(event) => {
        event.preventDefault();
        onClose?.();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        // Handled here, so the app around the page does not close the page too.
        event.preventDefault();
        event.stopPropagation();
        onClose?.();
      }}
    >
      <div className="rk-dialog-head">
        <h2 className="rk-dialog-title" id={id}>
          {title}
        </h2>
        <button
          type="button"
          className="rk-dialog-close"
          aria-label={words.t("close")}
          onClick={() => onClose?.()}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
      {children}
    </dialog>
  );
}
