import type {
  AdapterContext,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import {
  openOpenAiStyleRealtimeSession,
  realtimeAudioFormatSpec,
} from "../../../voice/realtime-ws.js";

export const XAI_REALTIME_MODEL = "grok-voice-latest";
const REALTIME_URL = "wss://api.x.ai/v1/realtime";
const DEFAULT_VOICE = "eve";

/** Opens an xAI Grok Voice Agent realtime session (PCM16 24 kHz in-app or G.711 μ-law 8 kHz). */
export function openXaiRealtimeSession(
  request: RealtimeVoiceSessionRequest,
  context: AdapterContext,
  /** Tests point this at a local server. */
  options: { url?: string } = {},
): Promise<RealtimeVoiceSession> {
  const model = request.model || XAI_REALTIME_MODEL;
  const url = new URL(options.url ?? REALTIME_URL);
  url.searchParams.set("model", model);
  const voice = request.voiceId?.trim().toLowerCase() || DEFAULT_VOICE;
  const format = realtimeAudioFormatSpec(request.audioFormat);

  return openOpenAiStyleRealtimeSession(
    {
      providerName: "xAI",
      screen: request.tools.some((tool) => tool.name === "screen"),
      url,
      apiKey: request.apiKey,
      onEvent: request.onEvent,
      signal: request.signal,
      sessionUpdate: {
        voice,
        instructions: request.instructions,
        turn_detection: { type: "server_vad" },
        audio: {
          input: { format },
          output: { format },
        },
        tools: request.tools.map((tool) => ({ type: "function", ...tool })),
      },
    },
    context,
  );
}
