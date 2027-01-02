import { Trans } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { RefObject } from "react";
import { useRef, useState } from "react";
import { useEventListener } from "../../lib/use-event-listener";

const SHOWN_MS = 5_000;

/**
 * Says how to leave when the page inside `page` fills the screen, as a browser does and the
 * desktop app does not. A popover opened after fullscreen started is drawn above it, in the app's
 * own document, which the page cannot reach.
 */
export function FullscreenNotice({ page }: { page: RefObject<HTMLElement | null> }) {
  const notice = useRef<HTMLParagraphElement>(null);
  const [entered, setEntered] = useState(0);
  const [shown, setShown] = useState(false);
  const hide = () => {
    notice.current?.hidePopover();
    setShown(false);
  };
  useEventListener(document, "fullscreenchange", () => {
    hide();
    if (!document.fullscreenElement || !page.current?.contains(document.fullscreenElement)) return;
    notice.current?.showPopover();
    setShown(true);
    setEntered((count) => count + 1);
  });
  useTimeout(hide, shown ? SHOWN_MS : null, entered);
  return (
    <p
      ref={notice}
      popover="manual"
      role="status"
      className="inset-x-0 top-6 bottom-auto mx-auto w-fit rounded-full bg-popover px-4 py-2 text-body text-popover-foreground shadow-md ring-1 ring-foreground/10"
    >
      {shown ? <Trans>Press Esc to exit full screen</Trans> : null}
    </p>
  );
}
