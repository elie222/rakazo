import type {
  AdapterContext,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { OPENAI_REALTIME_VOICES, openAIVoice } from "../../../voice/openai-voices.js";
import {
  openOpenAiStyleRealtimeSession,
  realtimeAudioFormatSpec,
} from "../../../voice/realtime-ws.js";
import { voiceLanguageHint } from "../../../voice/voice-http.js";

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
  const model = request.model || OPENAI_REALTIME_MODEL;
  const url = new URL(options.url ?? REALTIME_URL);
  url.searchParams.set("model", model);
  const language = voiceLanguageHint(request.language);
  const voice = openAIVoice(request.voiceId, OPENAI_REALTIME_VOICES);
  const screen = request.tools.some((tool) => tool.name === "screen");
  const fastScreen =
    screen && (model === OPENAI_REALTIME_MODEL || model === "gpt-realtime-2.1-mini");
  const format = realtimeAudioFormatSpec(request.audioFormat);

  return openOpenAiStyleRealtimeSession(
    {
      providerName: "OpenAI",
      url,
      apiKey: request.apiKey,
      onEvent: request.onEvent,
      signal: request.signal,
      screen,
      windowImages: screen,
      waitForView: screen,
      sessionUpdate: {
        type: "realtime",
        model,
        ...(fastScreen ? { reasoning: { effort: "minimal" } } : {}),
        instructions: request.instructions,
        output_modalities: ["audio"],
        audio: {
          input: {
            format,
            transcription: {
              // Stream partial words for guidance. Mini favors faster final transcripts.
              model:
                screen && model === OPENAI_REALTIME_MODEL
                  ? "gpt-realtime-whisper"
                  : TRANSCRIPTION_MODEL,
              ...(language?.length === 2 ? { language } : {}),
            },
            turn_detection: {
              ...(screen
                ? { type: "server_vad", silence_duration_ms: 220, prefix_padding_ms: 300 }
                : { type: "semantic_vad" }),
              create_response: !screen,
              interrupt_response: true,
            },
          },
          output: { format, voice },
        },
        tools: request.tools.map((tool) => ({ type: "function", ...tool })),
        tool_choice: "auto",
      },
    },
    context,
  );
}
