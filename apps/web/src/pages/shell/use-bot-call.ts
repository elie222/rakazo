import type { Bot, VoiceStatus } from "@rakazo/contracts";
import { useCallback, useRef } from "react";
import { setCallMinimized, startCall, useCallSession } from "../../lib/calls/call-session";

/** The call in progress, and calling a bot from the chat. */
export function useBotCall({
  phoneCallsEnabled,
  voiceStatus,
  openVoiceSettings,
}: {
  phoneCallsEnabled: boolean;
  voiceStatus: VoiceStatus | null;
  openVoiceSettings: () => void;
}) {
  const call = useCallSession();
  const openVoiceSettingsRef = useRef(openVoiceSettings);
  openVoiceSettingsRef.current = openVoiceSettings;
  /** Calls a bot, or opens voice settings first when no voice is connected. */
  const callBot = useCallback(
    (bot: Bot) => {
      if (!phoneCallsEnabled) return;
      if (!voiceStatus?.ready) {
        openVoiceSettingsRef.current();
        return;
      }
      startCall({
        botId: bot.id,
        botName: bot.name,
        botColor: bot.color,
        botAvatarSet: bot.avatarSet,
        transcribe: voiceStatus ? Boolean(voiceStatus.transcribe) : undefined,
      });
    },
    [phoneCallsEnabled, voiceStatus],
  );
  /** Returns to the call with this bot when there is one, or starts it. */
  const openCall = useCallback(
    (bot: Bot) => {
      if (call?.botId === bot.id) {
        setCallMinimized(false);
        return;
      }
      callBot(bot);
    },
    [call?.botId, callBot],
  );
  return { call, callBot, openCall };
}
