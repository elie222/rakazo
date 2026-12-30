import { t } from "@lingui/core/macro";
import type { Bot, ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import { speechFromMessage } from "@rakazo/core";
import { toast } from "@rakazo/ui-web";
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
  openVoiceSettings: RefObject<(() => void) | null>,
) {
  void speaker.speak(text, opts).then((error) => {
    if (!error || !openVoiceSettings.current) return;
    toast.error(error, {
      id: READ_ALOUD_TOAST,
      // The toast id is shared and an update keeps unset options, so other failures clear the action.
      action:
        error === voiceNotReadyText()
          ? { label: t`Open Voice settings`, onClick: () => openVoiceSettings.current?.() }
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
  sentRunIds,
  pendingSendBotId,
  openVoiceSettings,
}: {
  active: Bot | undefined;
  snapshot: ThreadSnapshot | null;
  callBotId: string | undefined;
  activeBotId: RefObject<string | undefined>;
  sentRunIds: RefObject<ReadonlySet<string>>;
  pendingSendBotId: string | undefined;
  openVoiceSettings: () => void;
}) {
  const openVoiceSettingsRef = useRef<(() => void) | null>(openVoiceSettings);
  useEffect(() => {
    openVoiceSettingsRef.current = openVoiceSettings;
  }, [openVoiceSettings]);
  // A space switch remounts the shell, so its toast would act on a shell that is gone.
  useEffect(
    () => () => {
      openVoiceSettingsRef.current = null;
      toast.dismiss(READ_ALOUD_TOAST);
    },
    [],
  );
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);
  const autoSpoken = useRef<string | null>(null);
  const autoSpokenBotId = useRef<string | null>(null);
  const hiddenReplyAwaitingReceipt = useRef<string | null>(null);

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
    const findLastBot = () => {
      for (let i = snapshot.messages.length - 1; i >= 0; i -= 1) {
        const message = snapshot.messages[i]!;
        if (message.role === "bot") return message;
      }
      return undefined;
    };
    if (autoSpokenBotId.current !== active.id) {
      hiddenReplyAwaitingReceipt.current = null;
      autoSpokenBotId.current = active.id;
      autoSpoken.current = findLastBot()?.id ?? null;
      return;
    }
    // An active call owns the speaker; another chat's replies must not cut into it.
    if (callBotId !== undefined || !active.autoSpeak) {
      autoSpoken.current = findLastBot()?.id ?? null;
      return;
    }
    if (snapshot.run && ["running", "queued", "leased"].includes(snapshot.run.status)) return;
    const lastBot = findLastBot();
    if (!lastBot || lastBot.id === autoSpoken.current) return;
    if (lastBot.externalChat) {
      hiddenReplyAwaitingReceipt.current = null;
      autoSpoken.current = lastBot.id;
      return;
    }
    const text = speechFromMessage(lastBot);
    if (!text) return;
    const sentHere = lastBot.runId && sentRunIds.current.has(lastBot.runId);
    const hidden =
      document.visibilityState !== "visible" || hiddenReplyAwaitingReceipt.current === lastBot.id;
    // Live events can finish the reply before this tab receives the send's run ID.
    if (hidden && !sentHere && lastBot.runId && pendingSendBotId === active.id) {
      hiddenReplyAwaitingReceipt.current = lastBot.id;
      return;
    }
    hiddenReplyAwaitingReceipt.current = null;
    autoSpoken.current = lastBot.id;
    if (hidden && !sentHere) return;
    readAloud(text, { botId: active.id, messageId: lastBot.id }, openVoiceSettingsRef);
  }, [
    snapshot?.messages,
    snapshot?.run?.status,
    snapshot?.botId,
    active?.autoSpeak,
    active?.id,
    callBotId,
    pendingSendBotId,
    sentRunIds,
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
    const text = speechFromMessage(message);
    const id = message.botId ?? activeBotId.current;
    if (!text || !id) return;
    // A manual read consumes the pending reply even if stopped before the receipt arrives.
    if (hiddenReplyAwaitingReceipt.current === message.id) {
      hiddenReplyAwaitingReceipt.current = null;
      autoSpoken.current = message.id;
    }
    readAloud(text, { botId: id, messageId: message.id }, openVoiceSettingsRef);
  }, []);

  return { speakingMessageId, speakMessage, callHoldsSpeaker: callBotId !== undefined };
}
