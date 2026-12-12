import type { Bot } from "@rakazo/contracts";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { useEffect, useRef } from "react";
import { memberMuted } from "../../../lib/bots/member-mute";

/**
 * Follows the member's own mute of the bot in the settings switch. The chat menu and other
 * devices change it without touching the bot, so a save in flight owns the value until it lands.
 */
export function useMemberNotify({
  bot,
  accepted,
  pendingSaves,
  revisions,
  setNotifyOnFinish,
}: {
  bot: Bot;
  accepted: MutableRefObject<{ notifyOnFinish: boolean }>;
  pendingSaves: MutableRefObject<number>;
  /** Bumped by every toggle, so a value older than the newest one can be dropped. */
  revisions: MutableRefObject<{ notifyOnFinish: number }>;
  setNotifyOnFinish: Dispatch<SetStateAction<boolean>>;
}) {
  // compat-shim(after v0.26.0): a server that predates `muted` only sends the shared switch.
  const memberNotify = !memberMuted(bot);
  const memberNotifyRef = useRef(memberNotify);
  memberNotifyRef.current = memberNotify;
  const reconcile = () => {
    const current = memberNotifyRef.current;
    const shown = accepted.current.notifyOnFinish;
    if (current === shown) return;
    setNotifyOnFinish((value) => (value === shown ? current : value));
    accepted.current = { ...accepted.current, notifyOnFinish: current };
  };
  const reconcileRef = useRef(reconcile);
  reconcileRef.current = reconcile;
  const pending = useRef<{ value: boolean; revision: number } | null>(null);
  // A mute that arrived during a save is newer than what that save wrote, so it wins once the
  // save settles, unless a toggle made after it arrived is newer still.
  const applyPending = () => {
    const queued = pending.current;
    pending.current = null;
    if (!queued || queued.revision !== revisions.current.notifyOnFinish) return;
    accepted.current = { ...accepted.current, notifyOnFinish: queued.value };
    setNotifyOnFinish(queued.value);
  };
  useEffect(() => {
    if (pendingSaves.current > 0) {
      pending.current = { value: memberNotify, revision: revisions.current.notifyOnFinish };
      return;
    }
    pending.current = null;
    reconcileRef.current();
  }, [memberNotify]);
  return { applyPending, reconcileRef };
}
