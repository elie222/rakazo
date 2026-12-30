import type {
  AdapterContext,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { OPENAI_REALTIME_VOICES, openAIVoice } from "../../../voice/openai-voices.js";
import { openRealtimeAudioSession } from "../../../voice/realtime-audio-session.js";
import { openAiLiveMeter } from "./realtime-usage.js";

export const OPENAI_REALTIME_MODEL = "gpt-realtime-2.1";
const REALTIME_URL = "wss://api.openai.com/v1/realtime";
const TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";

/** Opens an OpenAI Realtime session (G.711 μ-law 8 kHz for phone lines, or PCM16 24 kHz in-app). */
export function openOpenAIRealtimeSession(
  request: RealtimeVoiceSessionRequest,
  context: AdapterContext,
  /** Tests point this at a local server. */
  options: { url?: string } = {},
): Promise<RealtimeVoiceSession> {
  const model =
    !request.model || request.model === "gpt-realtime" ? OPENAI_REALTIME_MODEL : request.model;
  const screen = request.tools.some((tool) => tool.name === "screen");
  return openRealtimeAudioSession(request, context, {
    providerName: "OpenAI",
    meter:
      !screen && (model === OPENAI_REALTIME_MODEL || model === "gpt-realtime-2.1-mini")
        ? openAiLiveMeter(model, model !== OPENAI_REALTIME_MODEL)
        : undefined,
    url: new URL(options.url ?? REALTIME_URL),
    model,
    voice: openAIVoice(request.voiceId, OPENAI_REALTIME_VOICES),
    // Stream partial words for guidance. Mini favors faster final transcripts.
    transcriptionModel:
      screen && model === OPENAI_REALTIME_MODEL ? "gpt-realtime-whisper" : TRANSCRIPTION_MODEL,
    turnDetection: "semantic_vad",
    minimalReasoning: model === OPENAI_REALTIME_MODEL || model === "gpt-realtime-2.1-mini",
  });
}
