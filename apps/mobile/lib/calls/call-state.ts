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
  /** The bot's voice comes at the pace it is spoken, so the call offers no playback speed. */
  paced?: boolean;
  transcriptOpen: boolean;
  caption: string;
  heard: string;
  exchanges: CallExchange[];
};
