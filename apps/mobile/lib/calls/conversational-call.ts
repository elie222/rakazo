import { t } from "@lingui/core/macro";
import type { VoiceConversationEvent } from "@rakazo/contracts";
import { createVoiceMedia, ensureAiDataConsent } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { getLogger } from "@rakazo/logging/logger";
import type { ApiRequestContext } from "../api/api";
import { aiConsentCoalesceKey, allowPromptedAiConsent, rpc } from "../api/api";
import { voiceConversationEvents } from "../api/api-live";
import { promptAiConsent } from "../settings/ai-consent";
import { setCallAudio } from "../voice/voice";
import { ExpectedTurnFailure, microphonePermission } from "../voice/voice-clip";
import { liveCallAudio } from "./live-call-audio";

export function conversationalCall(
  input: {
    botId: string;
    expectedThreadId: string;
    model: string;
    callId: string;
    greeting?: boolean;
  },
  context: () => Promise<ApiRequestContext>,
  event: (event: VoiceConversationEvent) => void,
  error: (error: unknown) => void,
) {
  let stage = "consent";
  let webRTC: typeof import("react-native-webrtc") | undefined;
  let audio: ReturnType<typeof liveCallAudio>;
  let audioStarted = false;
  let audioClaimed = false;
  let interruption: { remove(): void } | undefined;
  let cleanupStarted = false;
  const cleanup = () => {
    if (cleanupStarted) return;
    cleanupStarted = true;
    interruption?.remove();
    if (audioClaimed) void bestEffort("Release call audio mode", setCallAudio(false));
    if (audioStarted && audio)
      void bestEffort("Release live call audio", audio.stopLiveCallAudio(input.callId));
  };
  const media = createVoiceMedia({
    microphone: async (signal) => {
      const requestContext = await context();
      await ensureAiDataConsent({
        uses: ["voice", "model", "memory"],
        status: () =>
          rpc(
            "aiConsent/status",
            { botId: input.botId, uses: ["voice", "model", "memory"] },
            { requestContext },
          ),
        allow: (value) => allowPromptedAiConsent(value, requestContext),
        prompt: promptAiConsent,
        coalesceKey: aiConsentCoalesceKey(requestContext),
      });
      signal.throwIfAborted();
      stage = "permission";
      if (!(await microphonePermission(signal)).granted)
        throw new ExpectedTurnFailure(t`Allow microphone access to call a bot.`);
      signal.throwIfAborted();
      audio = liveCallAudio();
      if (!audio) throw new ExpectedTurnFailure(t`Install an updated iOS build to use Live calls.`);
      webRTC = await import("react-native-webrtc");
      signal.throwIfAborted();
      stage = "audio";
      audioClaimed = true;
      await setCallAudio(true);
      signal.throwIfAborted();
      interruption = audio.addListener("onLiveCallInterrupted", (interrupted) => {
        if (interrupted.callId !== input.callId || signal.aborted) return;
        media.close();
        cleanup();
        error(new Error(t`The call was interrupted. Call again to reconnect.`));
      });
      audioStarted = true;
      await audio.startLiveCallAudio(input.callId);
      signal.throwIfAborted();
      stage = "microphone";
      return webRTC.mediaDevices.getUserMedia({ audio: true, video: false });
    },
    peer: (stream, fail) => {
      if (!webRTC) throw new Error(t`Could not start audio.`);
      const pc = new webRTC.RTCPeerConnection();
      const channel = pc.createDataChannel("voice-events");
      for (const track of stream.getTracks()) pc.addTrack(track, stream);
      let disconnected: ReturnType<typeof setTimeout> | undefined;
      pc.onconnectionstatechange = () => {
        clearTimeout(disconnected);
        if (pc.connectionState === "connected") event({ type: "ready" });
        if (pc.connectionState === "disconnected")
          disconnected = setTimeout(() => fail(new Error(t`The call disconnected.`)), 6000);
        if (pc.connectionState === "failed")
          fail(new Error(t`The voice connection was lost. Call again to reconnect.`));
      };
      pc.ontrack = () => {
        if (cleanupStarted || !audio) return;
        void audio.routeLiveCallAudio(input.callId).catch(fail);
      };
      return {
        async offer() {
          stage = "offer";
          await pc.setLocalDescription(await pc.createOffer({}));
          const sdp = pc.localDescription?.sdp;
          if (!sdp) throw new Error(t`Could not prepare microphone audio.`);
          return sdp;
        },
        async answer(sdp: string) {
          stage = "answer";
          await pc.setRemoteDescription({ type: "answer", sdp });
          stage = "conversation";
        },
        close() {
          clearTimeout(disconnected);
          pc.onconnectionstatechange = null;
          pc.ontrack = null;
          channel.close();
          pc.close();
          cleanup();
        },
      };
    },
    connect: async function* (offerSdp, signal) {
      stage = "signaling";
      const requestContext = await context();
      for await (const received of voiceConversationEvents(
        {
          botId: input.botId,
          expectedThreadId: input.expectedThreadId,
          model: input.model,
          offerSdp,
          greeting: input.greeting,
        },
        signal,
        requestContext,
      )) {
        if (received.type !== "ready") yield received;
      }
    },
    event,
    error: (failure) => {
      cleanup();
      getLogger().error("Live call failed", failure, { stage });
      error(failure);
    },
  });
  return {
    start: () => media.start().finally(cleanup),
    close: () => {
      media.close();
      cleanup();
    },
    mute: media.mute,
  };
}
