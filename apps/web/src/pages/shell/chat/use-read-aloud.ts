import type { Bot, ThreadMessage, ThreadSnapshot } from "@autobots/contracts";
import { speechFromBlocks } from "@autobots/core";
import { toast } from "@autobots/ui-web";
import { t } from "@lingui/core/macro";
import type { RefObject } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { speaker, voiceNotReadyText } from "../../../lib/calls/tts";

const READ_ALOUD_TOAST = "read-aloud-error";

/**
 * Chat read-aloud has no caption to carry a failure, so it surfaces as a toast. With no voice
 * connected, the toast opens Voice settings through the latest callback, since it can outlive the
 * render that started the read.
 */
function readAloud(
  text: string,
  opts: { botId: string; messageId: string },
  openVoiceSettings: RefObject<() => void>,
) {
  void speaker.speak(text, opts).then((error) => {
    if (!error) return;
    toast.error(error, {
      id: READ_ALOUD_TOAST,
      // The toast id is shared and an update keeps unset options, so other failures clear the action.
      action:
        error === voiceNotReadyText()
          ? { label: t`Open Voice settings`, onClick: () => openVoiceSettings.current() }
          : undefined,
    });
  });
}

/** Reads bot replies aloud: on request, and automatically for bots that speak their replies. */
export function useReadAloud({
  active,
  snapshot,
  callBotId,
  activeBotId,
  openVoiceSettings,
}: {
  active: Bot | undefined;
  snapshot: ThreadSnapshot | null;
  callBotId: string | undefined;
  activeBotId: RefObject<string | undefined>;
  openVoiceSettings: () => void;
}) {
  const openVoiceSettingsRef = useRef(openVoiceSettings);
  openVoiceSettingsRef.current = openVoiceSettings;
  // A space switch remounts the shell, so its toast would act on a shell that is gone.
  useEffect(
    () => () => {
      toast.dismiss(READ_ALOUD_TOAST);
    },
    [],
  );
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);
  const autoSpoken = useRef<string | null>(null);
  const autoSpokenBotId = useRef<string | null>(null);

  useEffect(() => {
    const unsubSpeech = speaker.subscribe((state) => {
      setSpeakingMessageId(state.status === "idle" ? null : (state.messageId ?? null));
    });
    return () => {
      unsubSpeech();
    };
  }, []);

  useEffect(() => {
    if (!active || !snapshot || snapshot.botId !== active.id) return;
    const lastBot = [...snapshot.messages].reverse().find((message) => message.role === "bot");
    if (autoSpokenBotId.current !== active.id) {
      autoSpokenBotId.current = active.id;
      autoSpoken.current = lastBot?.id ?? null;
      return;
    }
    // An active call owns the speaker; another chat's replies must not cut into it.
    if (callBotId !== undefined || !active.autoSpeak) {
      autoSpoken.current = lastBot?.id ?? null;
      return;
    }
    if (snapshot.run && ["running", "queued", "leased"].includes(snapshot.run.status)) return;
    if (!lastBot || lastBot.id === autoSpoken.current) return;
    const text = speechFromBlocks(lastBot.blocks);
    if (!text) return;
    autoSpoken.current = lastBot.id;
    readAloud(text, { botId: active.id, messageId: lastBot.id }, openVoiceSettingsRef);
  }, [
    snapshot?.messages,
    snapshot?.run?.status,
    snapshot?.botId,
    active?.autoSpeak,
    active?.id,
    callBotId,
  ]);

  const speakingMessageIdRef = useRef(speakingMessageId);
  speakingMessageIdRef.current = speakingMessageId;
  const callBotIdRef = useRef(callBotId);
  callBotIdRef.current = callBotId;
  const speakMessage = useCallback((message: ThreadMessage) => {
    if (speakingMessageIdRef.current === message.id) {
      speaker.stop();
      return;
    }
    // An active call owns the speaker; a manual read must not cut into it.
    if (callBotIdRef.current !== undefined) return;
    const text = speechFromBlocks(message.blocks);
    const id = message.botId ?? activeBotId.current;
    if (text && id) readAloud(text, { botId: id, messageId: message.id }, openVoiceSettingsRef);
  }, []);

  return { speakingMessageId, speakMessage, callHoldsSpeaker: callBotId !== undefined };
}
