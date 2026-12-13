import type { Bot, VoiceStatus } from "@rakazo/contracts";
import { conversationModel } from "../../lib/calls/call-language-preference";
import { setCallMinimized, startCall, useCallSession } from "../../lib/calls/call-session";
import { useCallVoice } from "../../lib/calls/device-voice";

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
  const voice = useCallVoice(phoneCallsEnabled ? voiceStatus : null);
  const selectedConversation = conversationModel.use();
  const model =
    voiceStatus?.conversationKey && voiceStatus.conversationKey === selectedConversation
      ? voiceStatus.conversationModel
      : undefined;
  const ready = voice.ready || Boolean(model);
  function callBot(bot: Bot) {
    if (!phoneCallsEnabled) return;
    if (!ready) {
      openVoiceSettings();
      return;
    }
    startCall({
      model,
      botId: bot.id,
      botName: bot.name,
      botColor: bot.color,
      botAvatarSet: bot.avatarSet,
      deviceVoice: voice.deviceVoice,
      transcribe: Boolean(voiceStatus?.transcribe),
      threadId: bot.threadId,
    });
  }
  function voiceCallFor(bot: Bot | undefined) {
    if (!phoneCallsEnabled || !bot) return undefined;
    const active = call?.botId === bot.id;
    return {
      ready,
      active,
      open: () => (active ? setCallMinimized(false) : callBot(bot)),
    };
  }
  return { call, callBot, voiceCallFor, voice };
}
