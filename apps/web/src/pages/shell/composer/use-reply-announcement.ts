import { useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { ThreadMessage } from "@rakazo/contracts";
import type { RefObject } from "react";
import { useEffect, useRef, useState } from "react";

/**
 * What the composer's live region says about the armed reply, and the cancel that keeps
 * "Reply cancelled" there. Arming or retargeting a reply also moves focus back to the field.
 */
export function useReplyAnnouncement({
  replyTarget,
  replyName,
  onClearReply,
  fieldRef,
}: {
  replyTarget?: ThreadMessage | null;
  replyName: string;
  onClearReply?: () => void;
  fieldRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const { t } = useLingui();
  const [replyAnnouncement, setReplyAnnouncement] = useState("");
  // What the live region currently holds — a send disarming the reply clears
  // "reply" text, while an explicit cancel must keep "Reply cancelled".
  const replyAnnouncementKind = useRef<"reply" | "cancelled" | null>(null);
  const prevReplyTarget = useRef<ThreadMessage | null>(null);
  const cancelReply = () => {
    replyAnnouncementKind.current = "cancelled";
    setPendingAnnounce(null);
    onClearReply?.();
    setReplyAnnouncement(t`Reply cancelled`);
    fieldRef.current?.focus();
  };
  // A new object restarts the wait; null cancels it.
  const [pendingAnnounce, setPendingAnnounce] = useState<object | null>(null);
  useTimeout(
    () => {
      replyAnnouncementKind.current = "reply";
      setReplyAnnouncement(t`Replying to ${replyName}`);
    },
    pendingAnnounce ? 50 : null,
    pendingAnnounce,
  );

  // Arming or retargeting a reply unmounts the control that started it, so
  // focus would drop to <body>; announce on start and when the target changes.
  // A same-id rerender (e.g. the display name resolving after arming) must not
  // cancel the pending announcement.
  useEffect(() => {
    const prev = prevReplyTarget.current;
    prevReplyTarget.current = replyTarget ?? null;
    if (!replyTarget) {
      // Cancel (or send) within the delay must not let a stale "Replying to"
      // overwrite the cancel announcement — kill the pending timer.
      setPendingAnnounce(null);
      // A send disarms the reply without touching the region — drop the stale
      // "Replying to" so it cannot linger or re-announce. An explicit cancel
      // sets "Reply cancelled" in the same event, so only clear "reply" text.
      if (replyAnnouncementKind.current === "reply") {
        replyAnnouncementKind.current = null;
        setReplyAnnouncement("");
      }
      return;
    }
    if (!prev || prev.id !== replyTarget.id) {
      // A quote strip promoted to the lead keeps the focus it had.
      if (!document.activeElement?.closest('[data-testid="quote-strips"]')) {
        fieldRef.current?.focus();
      }
      // Clear-then-set so a switch between same-author targets re-announces —
      // identical live-region text would otherwise be a no-op.
      setReplyAnnouncement("");
      replyAnnouncementKind.current = null;
      setPendingAnnounce({});
    }
  }, [replyTarget, replyName, t]);

  return { replyAnnouncement, cancelReply };
}
