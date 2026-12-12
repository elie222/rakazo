import { useState } from "react";
import { usePreloadRecoveryState } from "../../lib/platform/preload-recovery";

/** Which bot-to-bot conversation and which bot event are open over the chat. */
export function useCollaborationOverlays() {
  const [peerConversation, setPeerConversation] = usePreloadRecoveryState<{
    peerBotId: string;
    peerBotName: string;
  } | null>("peerConversation", null);
  const [botEventId, setBotEventId] = useState<string | null>(null);
  return { peerConversation, setPeerConversation, botEventId, setBotEventId };
}
