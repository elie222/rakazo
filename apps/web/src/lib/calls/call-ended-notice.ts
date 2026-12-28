import { CALL_ENDED_HOLD_MS, createCallEndedNoticeStore } from "@rakazo/core";
import { useSyncExternalStore } from "react";
import { playCallEndSound, stopCallEndSound } from "./call-sounds.js";
import type { CallState } from "./call-state.js";

/** The panel that stays up for a moment after the live call is gone. */
export type CallEndedNotice = Pick<
  CallState,
  "botId" | "botName" | "botColor" | "botAvatarSet" | "minimized"
>;

const ended = createCallEndedNoticeStore<CallEndedNotice>(CALL_ENDED_HOLD_MS);

export function getEndedNotice(): CallEndedNotice | null {
  return ended.get();
}

export function useCallEndedNotice(): CallEndedNotice | null {
  return useSyncExternalStore(ended.subscribe, getEndedNotice, getEndedNotice);
}

export function clearEndedNotice(): void {
  ended.clear();
  stopCallEndSound();
}

export function announceCallEnded(call: CallState): void {
  ended.announce({
    botId: call.botId,
    botName: call.botName,
    botColor: call.botColor,
    botAvatarSet: call.botAvatarSet,
    minimized: call.minimized,
  });
  playCallEndSound();
}
