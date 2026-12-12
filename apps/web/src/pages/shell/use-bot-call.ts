import type { Bot, VoiceStatus } from "@rakazo/contracts";
import { setCallMinimized, startCall, useCallSession } from "../../lib/calls/call-session";
import { useDeviceCallVoice } from "../../lib/calls/device-voice";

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
  const deviceVoice = useDeviceCallVoice(phoneCallsEnabled ? voiceStatus : null);
  const ready = Boolean(voiceStatus?.ready || deviceVoice);
  function callBot(bot: Bot) {
    if (!phoneCallsEnabled) return;
    if (!ready) {
      openVoiceSettings();
      return;
    }
    startCall({
      botId: bot.id,
      botName: bot.name,
      botColor: bot.color,
      botAvatarSet: bot.avatarSet,
      deviceVoice,
      transcribe: Boolean(voiceStatus?.transcribe),
      threadId: bot.threadId,
    });
  }
  function voiceCallFor(bot: Bot | undefined) {
    if (!phoneCallsEnabled || !bot || (call && call.botId !== bot.id)) return undefined;
    return {
      ready,
      active: Boolean(call),
      open: () => (call ? setCallMinimized(false) : callBot(bot)),
    };
  }
  return { call, callBot, voiceCallFor, deviceVoice };
}
