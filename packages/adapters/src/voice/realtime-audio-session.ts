import type { LookupFunction } from "node:net";
import type {
  AdapterContext,
  RealtimeVoiceSession,
  RealtimeVoiceSessionRequest,
} from "@rakazo/adapter-kit";
import { openOpenAiStyleRealtimeSession, realtimeAudioFormatSpec } from "./realtime-ws.js";
import { voiceLanguageHint } from "./voice-http.js";

interface RealtimeAudioServer {
  providerName: string;
  url: URL;
  lookup?: LookupFunction;
  model: string;
  /** False when the endpoint takes the model only from the URL. */
  sessionModel?: boolean;
  voice?: string;
  transcriptionModel: string;
  turnDetection: "semantic_vad" | "server_vad";
  meter?: Parameters<typeof openOpenAiStyleRealtimeSession>[0]["meter"];
  minimalReasoning?: boolean;
}

/** Shared OpenAI Realtime wire format. Each adapter chooses its endpoint and model defaults. */
export function openRealtimeAudioSession(
  request: RealtimeVoiceSessionRequest,
  context: AdapterContext,
  server: RealtimeAudioServer,
): Promise<RealtimeVoiceSession> {
  return openOpenAiStyleRealtimeSession(realtimeAudioConfig(request, server), context);
}

export function realtimeAudioConfig(
  request: RealtimeVoiceSessionRequest,
  server: RealtimeAudioServer,
) {
  const { url, model } = server;
  url.searchParams.set("model", model);
  const language = voiceLanguageHint(request.language);
  const screen = request.tools.some((tool) => tool.name === "screen");
  const format = realtimeAudioFormatSpec(request.audioFormat);

  return {
    meter: server.meter,
    providerName: server.providerName,
    lookup: server.lookup,
    url,
    apiKey: request.apiKey,
    onEvent: request.onEvent,
    onCaption: request.onCaption,
    signal: request.signal,
    screen,
    windowImages: screen,
    waitForView: screen,
    sessionUpdate: {
      type: "realtime",
      ...(server.sessionModel === false ? {} : { model }),
      ...(screen && server.minimalReasoning ? { reasoning: { effort: "minimal" } } : {}),
      instructions: request.instructions,
      output_modalities: ["audio"],
      audio: {
        input: {
          format,
          transcription: {
            model: server.transcriptionModel,
            ...(language?.length === 2 ? { language } : {}),
          },
          turn_detection: {
            ...(screen
              ? { type: "server_vad", silence_duration_ms: 220, prefix_padding_ms: 300 }
              : { type: server.turnDetection }),
            create_response: !screen,
            interrupt_response: true,
          },
        },
        output: { format, voice: server.voice },
      },
      tools: request.tools.map((tool) => ({ type: "function", ...tool })),
      tool_choice: "auto",
    },
  };
}
