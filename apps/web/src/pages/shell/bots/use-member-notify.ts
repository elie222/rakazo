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
  setNotifyOnFinish,
}: {
  bot: Bot;
  accepted: MutableRefObject<{ notifyOnFinish: boolean }>;
  pendingSaves: MutableRefObject<number>;
  setNotifyOnFinish: Dispatch<SetStateAction<boolean>>;
}) {
  // compat-shim(after v0.20.0): a server that predates `muted` only sends the shared switch.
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
  const pending = useRef<boolean | null>(null);
  // A mute that arrived during a save is newer than what that save wrote, so it wins once the
  // save settles, whether it succeeded or not.
  const applyPending = () => {
    if (pending.current === null) return;
    accepted.current = { ...accepted.current, notifyOnFinish: pending.current };
    setNotifyOnFinish(pending.current);
    pending.current = null;
  };
  useEffect(() => {
    if (pendingSaves.current > 0) {
      pending.current = memberNotify;
      return;
    }
    pending.current = null;
    reconcileRef.current();
  }, [memberNotify]);
  return { applyPending, reconcileRef };
}
