import type { BotAvatarSet } from "@rakazo/contracts";
import type { CallExchange } from "@rakazo/core";

export type CallPhase = "connecting" | "listening" | "thinking" | "speaking";

export type CallState = {
  botId: string;
  botName: string;
  botColor: string;
  botAvatarSet?: BotAvatarSet;
  phase: CallPhase;
  live?: boolean;
  muted: boolean;
  transcriptOpen: boolean;
  caption: string;
  heard: string;
  exchanges: CallExchange[];
};
