import type { VoiceStatus } from "@rakazo/contracts";
import { requestDeadline, supportedSpeechTag, VOICE_RESPONSE_TIMEOUT_MS } from "@rakazo/core";
import { isNoveltyVoice } from "@rakazo/core/voice-assignment";
import { useEffect, useState } from "react";
import { useEventListener } from "../use-event-listener";
import { callAutoLanguage } from "./call-language-preference";
import { callInputAvailable, recognitionLanguage } from "./dictation";
import { speechRate } from "./speech-rate-preference";

export function localVoice(voices: SpeechSynthesisVoice[], language: string) {
  const local = voices.filter(
    (voice) =>
      voice.localService && !isNoveltyVoice({ identifier: voice.voiceURI, name: voice.name }),
  );
  const tag = supportedSpeechTag(
    language,
    local.map((voice) => voice.lang),
  );
  const candidates = local.filter((voice) => voice.lang === tag);
  return candidates.find((voice) => voice.default) ?? candidates[0];
}

/** Included transcription can outlast synthesis. An unfinished personal setup has no voice ID. */
export function canUseDeviceOutput(status: VoiceStatus, automatic: boolean) {
  return (
    !automatic &&
    !status.ready &&
    (!status.configured || (status.transcribe && Boolean(status.voiceId)))
  );
}

/** Some browsers populate the voice list only after the first getVoices call. */
export function useCallVoice(status: VoiceStatus | null | undefined) {
  const automatic = callAutoLanguage.use();
  const canListen = callInputAvailable(Boolean(status?.transcribe), automatic);
  const language =
    status &&
    canUseDeviceOutput(status, automatic) &&
    typeof SpeechSynthesisUtterance !== "undefined" &&
    canListen
      ? recognitionLanguage()
      : undefined;
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const engine = language ? window.speechSynthesis : undefined;
  useEventListener(engine, "voiceschanged", () => {
    if (engine) setVoices(engine.getVoices());
  });
  useEffect(() => {
    if (engine) setVoices(engine.getVoices());
  }, [engine]);
  const deviceVoice = language ? localVoice(voices, language) : undefined;
  // A call that is always live sends its audio to the provider and needs no recognition here.
  const ready = status?.realtimeOnly
    ? status.ready
    : canListen && Boolean(status?.ready || deviceVoice);
  return { deviceVoice, ready };
}

export function speakOnDevice(text: string, voice: SpeechSynthesisVoice, signal: AbortSignal) {
  return new Promise<"ended" | "failed" | "stopped">((resolve) => {
    if (signal.aborted) return resolve("stopped");
    const speech = new SpeechSynthesisUtterance(text);
    speech.voice = voice;
    speech.lang = voice.lang;
    speech.rate = speechRate.get();
    const deadline = requestDeadline(VOICE_RESPONSE_TIMEOUT_MS, "Device speech timed out", signal);
    const finish = (end: "ended" | "failed" | "stopped") => {
      deadline.signal.removeEventListener("abort", stop);
      deadline.dispose();
      speech.onend = speech.onerror = null;
      resolve(end);
    };
    const stop = () => {
      finish(signal.aborted ? "stopped" : "failed");
      window.speechSynthesis.cancel();
    };
    speech.onend = () => finish("ended");
    speech.onerror = () => finish("failed");
    deadline.signal.addEventListener("abort", stop);
    try {
      window.speechSynthesis.speak(speech);
    } catch {
      finish("failed");
    }
  });
}
