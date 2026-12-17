import type { BotAvatarSet } from "@rakazo/contracts";
import type { CallExchange } from "@rakazo/core";

export type CallPhase = "listening" | "thinking" | "speaking";

export type CallState = {
  botId: string;
  botName: string;
  botColor: string;
  botAvatarSet?: BotAvatarSet;
  phase: CallPhase;
  muted: boolean;
  /** The connection is lost and the live call is being taken back. */
  reconnecting?: boolean;
  transcriptOpen: boolean;
  caption: string;
  heard: string;
  exchanges: CallExchange[];
};

// A burst of audio chunks can repeat "speaking" faster than React can render.
export function callStateChanged(state: CallState, patch: Partial<CallState>): boolean {
  const keys = Object.keys(patch) as (keyof CallState)[];
  return keys.some((key) => !Object.is(state[key], patch[key]));
}
