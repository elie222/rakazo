import { t } from "@lingui/core/macro";
import type { VoiceConversationEvent } from "@rakazo/contracts";
import { createVoiceMedia, ensureAiDataConsent } from "@rakazo/core";
import { createSpaceRpc, selectedSpaceId } from "../query/rpc.js";
import { promptDataConsent } from "./voice-consent.js";

export function conversationalCall(
  input: { botId: string; expectedThreadId: string; model: string },
  event: (event: VoiceConversationEvent) => void,
  error: (error: unknown) => void,
) {
  const rpc = createSpaceRpc(selectedSpaceId());
  return createVoiceMedia({
    microphone: async (signal) => {
      await ensureAiDataConsent({
        uses: ["voice", "model", "memory"],
        status: () =>
          rpc.aiConsent.status({ botId: input.botId, uses: ["voice", "model", "memory"] }),
        allow: (value) => rpc.aiConsent.allow(value),
        prompt: (recipient, url) => promptDataConsent(recipient, url, signal),
      });
      signal.throwIfAborted();
      return navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
    },
    peer: (stream, fail) => {
      const pc = new RTCPeerConnection();
      const audio = new Audio();
      audio.autoplay = true;
      pc.ontrack = (received) => {
        audio.srcObject = received.streams[0] ?? new MediaStream([received.track]);
        void audio
          .play()
          .catch(() => fail(new Error(t`Audio playback was blocked. Start the call again.`)));
      };
      let disconnected: ReturnType<typeof setTimeout> | undefined;
      pc.onconnectionstatechange = () => {
        clearTimeout(disconnected);
        if (pc.connectionState === "disconnected")
          disconnected = setTimeout(() => fail(new Error(t`The call disconnected.`)), 6000);
        if (pc.connectionState === "connected") event({ type: "ready" });
        if (pc.connectionState === "failed")
          fail(new Error(t`The voice connection was lost. Call again to reconnect.`));
      };
      for (const track of stream.getTracks()) pc.addTrack(track, stream);
      const channel = pc.createDataChannel("voice-events");
      return {
        async offer() {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          const sdp = pc.localDescription?.sdp;
          if (!sdp) throw new Error(t`Could not prepare microphone audio.`);
          return sdp;
        },
        async answer(sdp) {
          await pc.setRemoteDescription({ type: "answer", sdp });
        },
        close() {
          clearTimeout(disconnected);
          pc.ontrack = null;
          pc.onconnectionstatechange = null;
          channel.close();
          pc.close();
          audio.pause();
          audio.srcObject = null;
        },
      };
    },
    connect: async function* (offerSdp, signal) {
      const events = await rpc.threads.converse({ ...input, offerSdp }, { signal });
      for await (const event of events) {
        if (event.type !== "ready") yield event;
      }
    },
    event,
    error,
  });
}
