export const WHATSAPP_SESSION_WINDOW_MS = 24 * 60 * 60 * 1000;

export type ChannelChatKind = "dm" | "group";

export type CrossChannelContextPolicy = {
  shareMemory: boolean;
  shareTranscript: boolean;
};

/**
 * Whether a WhatsApp Business Cloud free-form outbound message is allowed right now.
 * Outside the 24-hour window after the user's last inbound message, a pre-approved
 * template is required instead.
 */
export function canSendWhatsAppFreeform(input: {
  lastUserMessageAtMs: number | null | undefined;
  nowMs?: number;
}): boolean {
  if (input.lastUserMessageAtMs === null || input.lastUserMessageAtMs === undefined) return false;
  if (!Number.isFinite(input.lastUserMessageAtMs)) return false;
  const nowMs = input.nowMs ?? Date.now();
  const elapsed = nowMs - input.lastUserMessageAtMs;
  return elapsed >= 0 && elapsed < WHATSAPP_SESSION_WINDOW_MS;
}

/**
 * Decide what context carries between two messaging chats for a bot.
 * Memory is shared across 1:1 chats for the same user and bot, while transcripts
 * stay scoped per chat and a 1:1 context never carries into a group.
 */
export function resolveCrossChannelContextPolicy(input: {
  sourceKind: ChannelChatKind;
  targetKind: ChannelChatKind;
  sameUser: boolean;
  sameBot: boolean;
  sameChat?: boolean;
}): CrossChannelContextPolicy {
  if (input.sameChat) {
    return { shareMemory: true, shareTranscript: true };
  }
  const shareMemory =
    input.sameUser && input.sameBot && input.sourceKind === "dm" && input.targetKind === "dm";
  return {
    shareMemory,
    shareTranscript: false,
  };
}
