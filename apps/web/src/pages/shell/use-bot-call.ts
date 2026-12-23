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
  spaceId,
}: {
  bot: Bot | undefined;
  phoneCallsEnabled: boolean;
  /** Undefined while it loads, null when it could not. */
  voiceStatus: VoiceStatus | null | undefined;
  openVoiceSettings: () => void;
  /** The shell's Space, where its calls run. */
  spaceId: string | null;
}) {
  const call = useCallSession();
  const callVoice = useCallVoice(phoneCallsEnabled ? voiceStatus : null);
  /** How a call talks, whichever side places it. */
  const voice = {
    ...callVoice,
    transcribe: voiceStatus ? Boolean(voiceStatus.transcribe) : undefined,
    realtime: Boolean(voiceStatus?.realtime && !callVoice.deviceVoice),
    realtimeOnly: voiceStatus?.realtimeOnly,
    liveFallbacks: voiceStatus?.liveFallbacks,
  };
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
      transcribe: Boolean(voice.transcribe),
      realtime: voice.realtime,
      realtimeOnly: voice.realtimeOnly,
      liveFallbacks: voice.liveFallbacks,
      threadId: bot.threadId,
      spaceId,
    });
  }, [
    bot,
    phoneCallsEnabled,
    voice.ready,
    voice.deviceVoice,
    voice.transcribe,
    voice.realtime,
    voice.realtimeOnly,
    voice.liveFallbacks,
    spaceId,
  ]);
  const active = call?.botId === bot?.id;
  // Until the status loads, calling cannot tell a voice that is set up from one that is not.
  const loading = voiceStatus === undefined;
  const canCall = Boolean(phoneCallsEnabled && bot);
  const onCallBack = canCall && !loading ? callBot : undefined;
  const voiceCall = canCall
    ? {
        ready: voice.ready,
        loading: loading && !active,
        active,
        open: active ? () => setCallMinimized(false) : callBot,
      }
    : undefined;
  return { call, onCallBack, voiceCall, voice };
}
