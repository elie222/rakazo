import type { Bot, VoiceStatus } from "@rakazo/contracts";
import { useCallback, useLayoutEffect, useRef } from "react";
import { setCallMinimized, startCall, useCallSession } from "../../lib/calls/call-session";
import { useCallVoice } from "../../lib/calls/device-voice";

/** The call in progress, and calling a bot from the chat. */
export function useBotCall({
  bot,
  phoneCallsEnabled,
  voiceStatus,
  openVoiceSettings,
}: {
  bot: Bot | undefined;
  phoneCallsEnabled: boolean;
  voiceStatus: VoiceStatus | null;
  openVoiceSettings: () => void;
}) {
  const call = useCallSession();
  const voice = useCallVoice(phoneCallsEnabled ? voiceStatus : null);
  const settings = useRef(openVoiceSettings);
  useLayoutEffect(() => {
    settings.current = openVoiceSettings;
  }, [openVoiceSettings]);
  const callBot = useCallback(() => {
    if (!phoneCallsEnabled || !bot) return;
    if (!voice.ready) {
      settings.current();
      return;
    }
    startCall({
      botId: bot.id,
      botName: bot.name,
      botColor: bot.color,
      botAvatarSet: bot.avatarSet,
      deviceVoice: voice.deviceVoice,
      transcribe: Boolean(voiceStatus?.transcribe),
      liveFallbacks: voiceStatus?.liveFallbacks,
      realtime: Boolean(voiceStatus?.realtime && !voice.deviceVoice),
      realtimeOnly: voiceStatus?.realtimeOnly,
      threadId: bot.threadId,
    });
  }, [
    bot,
    phoneCallsEnabled,
    voice.ready,
    voice.deviceVoice,
    voiceStatus?.transcribe,
    voiceStatus?.liveFallbacks,
    voiceStatus?.realtime,
    voiceStatus?.realtimeOnly,
  ]);
  const active = call?.botId === bot?.id;
  const onCallBack = phoneCallsEnabled && bot ? callBot : undefined;
  const voiceCall = onCallBack
    ? {
        ready: voice.ready,
        active,
        open: active ? () => setCallMinimized(false) : onCallBack,
      }
    : undefined;
  return { call, onCallBack, voiceCall, voice };
}
